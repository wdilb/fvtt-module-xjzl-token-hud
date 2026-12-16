/**
 * Player Control HUD Logic
 * 玩家控制 HUD 逻辑类
 */
export class PlayerHUD {

    // 定义一个防抖函数变量，防止短时间内多次重绘导致性能问题
    static debouncedRender = null;
    static initialized = false;
    static renderVersion = 0;
    static panelStates = new Map();
    static recentMoves = new Map();
    static pinQueues = new Map();
    static endingTurn = false;

    /**
     * 打开系统状态工具并锁定当前 Actor，复用 xjzl-system 的唯一状态盘入口。
     * @param {Actor} actor - 当前受控角色
     * @param {Function} [isCurrent] - 异步打开期间校验当前绑定角色是否仍有效
     * @returns {Promise<void>}
     */
    static async openStatusPicker(actor, isCurrent = () => true) {
        try {
            if (!isCurrent()) return;
            const effectPicker = game.xjzl?.api?.effectPicker;
            if (typeof effectPicker?.openForActor === "function") {
                await effectPicker.openForActor(actor);
                return;
            }
            const DialogClass = game.xjzl?.applications?.EffectSelectionDialog;
            if (typeof DialogClass?.openForActor === "function") {
                await DialogClass.openForActor(actor);
                return;
            }
            // 仅在未暴露公开入口的旧版源码开发目录中回退到动态导入。
            const moduleUrl = foundry.utils.getRoute("systems/xjzl-system/module/applications/effect-selection-dialog.mjs");
            const { EffectSelectionDialog } = await import(moduleUrl);
            if (isCurrent()) await EffectSelectionDialog.openForActor(actor);
        } catch (err) {
            console.error("XJZL Token HUD | 打开状态工具失败:", err);
            ui.notifications?.error("打开状态工具失败，请确认 xjzl-system 已更新至支持 HUD 状态盘入口的版本。");
        }
    }

    /**
     * 初始化监听器
     * 在 Foundry VTT 启动或模块加载时调用
     */
    static init() {
        if (this.initialized) return;
        this.initialized = true;

        // 创建防抖版本的 renderHUD
        // 50ms 的延迟足以合并人类的框选操作，但人眼感觉不到延迟
        this.debouncedRender = foundry.utils.debounce(() => this.renderHUD(), 50);
        this.debouncedLayout = foundry.utils.debounce(() => {
            this.updateSafeArea(document.getElementById("xjzl-player-hud"));
        }, 50);

        // 1. 监听 Token 选中 (使用防抖)
        // 无论是选中 1 个还是框选 100 个，50ms 内的操作都会被合并为一次调用
        Hooks.on("controlToken", () => this.debouncedRender());
        Hooks.on("updateUser", user => {
            if (user.id === game.user.id) this.debouncedRender();
        });
        // 接管持续整个客户端会话，避免折叠、切换角色或场景时重新弹出系统动作窗。
        this.claimTracker();
        Hooks.on("xjzl.actionTrackerReady", () => {
            this.claimTracker();
            this.debouncedRender();
        });

        // 只记录本机已经生成消息的武学，不把取消配置或取消选人计入最近。
        Hooks.on("xjzl.rollMove", (item, move, message) => {
            const actor = item.actor;
            if (!message || !actor?.isOwner || !move?.id) return;
            const ref = item.id + "." + move.id;
            const recent = this.recentMoves.get(actor.uuid) || [];
            this.recentMoves.set(actor.uuid, [ref, ...recent.filter(key => key !== ref)].slice(0, 8));
            if (actor === this.currentActor) this.debouncedRender();
        });

        // 2. 监听数据变化 (使用防抖)
        // 只有当变化的 Actor 是当前被选中的 Actor 时才重绘
        Hooks.on("updateActor", (actor) => {
            if (this.currentActor?.uuid === actor.uuid || actor.id === game.user.character?.id || canvas.tokens?.controlled.some(t => t.actor?.id === actor.id)) this.debouncedRender();
        });

        // 3. 物品更新 (使用防抖)
        // 例如：消耗品数量变化、装备穿脱、招式修改
        for (const hook of ["createItem", "updateItem", "deleteItem"]) {
            Hooks.on(hook, item => {
                if (item.parent?.uuid === this.currentActor?.uuid) this.debouncedRender();
            });
        }
        Hooks.on("createToken", () => this.debouncedRender());
        Hooks.on("updateToken", (_, changes) => {
            if (["hidden", "actorId", "actorLink", "name"].some(key => key in changes)) this.debouncedRender();
        });
        for (const hook of ["deleteCombat", "createCombatant", "deleteCombatant", "updateCombatant"]) {
            Hooks.on(hook, () => this.debouncedRender());
        }
        Hooks.on("canvasTearDown", () => {
            this.renderVersion++;
            this.panelStates.clear();
            document.getElementById("xjzl-player-hud")?.remove();
        });

        // 状态创建、叠层、持续时间和移除不会稳定地触发 Actor 更新，单独监听以保持状态胶囊即时同步。
        for (const hookName of ["createActiveEffect", "updateActiveEffect", "deleteActiveEffect"]) {
            Hooks.on(hookName, (effect) => {
                const effectActorUuid = effect.actor?.uuid || effect.parent?.actor?.uuid;
                // 删除 Hook 的 parent 在部分时机已经被清空，无法确认归属时刷新一次是安全的。
                if (!effectActorUuid || this.currentActor?.uuid === effectActorUuid) this.debouncedRender();
            });
        }

        // 4. 时间和战斗轮次更新 (使用防抖)
        // V14 的 ActiveEffect.duration 派生剩余值依赖世界时间和战斗上下文。
        Hooks.on("updateWorldTime", () => this.debouncedRender());
        Hooks.on("updateCombat", () => this.debouncedRender());

        // 5. 删除 Token (强制刷新)
        Hooks.on("deleteToken", () => this.debouncedRender());

        // 原生技能栏渲染或窗口尺寸变化时，重新计算 HUD 的安全区。
        Hooks.on("renderHotbar", () => this.debouncedLayout());
        window.addEventListener("resize", () => this.debouncedLayout());

        // ==========================================
        // 初始化时主动检查并渲染一次
        // 解决 F5 刷新后，Token 已被选中但不显示 HUD 的问题
        // ==========================================
        this.debouncedRender();
    }

    /**
     * 解析 HUD 角色来源：单选 Token 优先；普通玩家零选中时可按偏好回退到绑定角色。
     * 回退角色仅在当前场景恰有一个可见 Token 时开放依赖位置的动作。
     */
    static get source() {
        if (!canvas?.ready || !canvas.tokens) return null;
        const selected = canvas.tokens.controlled;
        if (selected.length > 1) return null;
        let token = selected[0];
        if (!token) {
            if (game.user.isGM || !game.settings.get("xjzl-token-hud", "useBoundCharacterFallback")) return null;
            const bound = game.user.character;
            if (!bound?.isOwner || bound.type === "container") return null;
            const matches = canvas.tokens.placeables.filter(t => t.document.actorId === bound.id
                && !t.document.hidden && t.isVisible && t.visible !== false && t.actor?.isOwner);
            if (matches.length !== 1) return { actor: bound, token: null };
            token = matches[0];
        }
        const actor = token.actor;
        return actor?.isOwner && actor.type !== "container" ? { actor, token } : null;
    }

    static get currentActor() {
        return this.source?.actor;
    }

    /** 系统仍负责动作计数，只接管独立窗口的显示。 */
    static claimTracker() {
        return game.xjzl?.api?.actionTracker?.setPresentationOwner?.("xjzl-token-hud:player-hud") ?? false;
    }

    /** 同一角色可有多个参战 Token，结束回合只能作用于本场景的当前行动者。 */
    static getTurn(token) {
        const combat = game.combat;
        if (!token || !combat?.isActive || !combat.started) return null;
        const matches = c => c?.token?.uuid === token.document.uuid;
        if (!combat.turns.some(matches)) return null;
        const active = combat.combatant;
        const next = combat.nextCombatant;
        const visible = next && (game.user.isGM || (!next.hidden && !next.token?.hidden && next.token?.object?.isVisible));
        return {
            label: matches(active) ? "正在行动" : visible && matches(next) ? "下一位" : "等待",
            nextName: visible ? next.name : null,
            canEnd: matches(active) && (game.user.isGM || active.isOwner)
                && combat.canUserModify(game.user, "update", { round: combat.round, turn: combat.turn }),
            combatId: combat.id, combatantId: active?.id, round: combat.round, turn: combat.turn
        };
    }

    /**
     * [辅助方法] 清洗富文本
     * 将 HTML 转换为适合 Tooltip 显示的纯文本，但保留换行
     */
    static cleanRichText(text) {
        if (!text) return "";
        return text
            .replace(/<br\s*\/?>/gi, '\n') // 将 HTML 换行转为文本换行
            .replace(/<\/(p|div|h[1-6]|li|ul|ol)>/gi, '\n') // 将块级元素结束符转为换行
            .replace(/<[^>]+>/g, '')       // 删掉剩余所有标签
            .replace(/&nbsp;/g, ' ')       // 修复空格
            .replace(/"/g, '&quot;')       // 修复引号
            .trim();
    };

    /**
     * 清洗招式描述时保留系统生成的等级公式结果标记。
     * 截断在恢复 HTML 标记前完成，避免标签长度影响 120 字限制。
     */
    static cleanFormulaDescription(text, maxLength = 0) {
        if (!text) return "";

        const formulaResults = [];
        const tokenized = text.replace(
            /<span class="xjzl-level-formula-result">([^<]*)<\/span>/g,
            (_match, result) => String.fromCharCode(0xE000 + formulaResults.push(result) - 1)
        );
        let cleaned = this.cleanRichText(tokenized);
        const truncated = maxLength > 0 && cleaned.length > maxLength;
        if (truncated) cleaned = cleaned.substring(0, maxLength);

        for (const [index, result] of formulaResults.entries()) {
            cleaned = cleaned.replace(
                String.fromCharCode(0xE000 + index),
                `<span class='xjzl-level-formula-result'>${result}</span>`
            );
        }
        return truncated ? `${cleaned}...` : cleaned;
    }

    /**
     * 构建详细的招式 Tooltip HTML
     * 复刻 Character Sheet 的样式，显示类型、消耗、伤害预览等
     * 
     * @param {Item} item - 武学物品对象
     * @param {Object} move - 招式数据对象
     * @param {Object} derivedData - (可选) 计算后的衍生数据，包含 damage 和 cost
     */
    static _buildMoveTooltip(item, move, derivedData) {
        // 1. 准备基础标签数据
        // 获取本地化文本，如果没找到则显示 key
        const typeLabel = game.i18n.localize(`XJZL.Wuxue.Type.${move.type}`) || move.type;
        // 计算后的等级 (如果有 computedLevel 属性，否则显示未知)
        const levelVal = move.computedLevel !== undefined ? move.computedLevel : (derivedData?.level || "?");
        const levelLabel = game.i18n.localize(`XJZL.Wuxue.Moves.Levels.${levelVal}`) || `Lv.${levelVal}`;

        // 2. 定义样式常量 (内联样式以确保在 HUD 中正确显示)
        const sContainer = "text-align:left; min-width:220px; max-width:280px; font-family:var(--font-serif); font-size:13px;";
        const sHeader = "border-bottom:1px solid rgba(255,255,255,0.2); margin-bottom:6px; padding-bottom:4px; display:flex; justify-content:space-between; align-items:center;";
        const sTypeBadge = "font-size:10px; color:#ffd700; border:1px solid #555; padding:1px 5px; border-radius:4px; background:rgba(0,0,0,0.3);";
        const sSubInfo = "display:flex; justify-content:space-between; font-size:11px; color:#aaa; margin-bottom:6px;";

        // 开始构建 HTML 字符串
        let html = `<div style='${sContainer}'>`;

        // --- 头部: 招式名 + 类型 Badge ---
        html += `<div style='${sHeader}'>
                    <span style='font-weight:bold; color:#fff; font-size:14px;'>${this.cleanRichText(move.name)}</span>
                    <span style='${sTypeBadge}'>${typeLabel}</span>
                 </div>`;

        // --- 次级信息: 所属武学 | 等级 | 动作消耗 |距离 ---
        let actionHtml = "";
        if (move.actionCost && move.actionCost !== "无") {
            const actionClass = move.formulaFields?.actionCost ? "xjzl-level-formula-result" : "";
            actionHtml = `<span style='color:#e67e22; margin-right:8px; font-weight:bold;'><i class='fas fa-clock'></i> <span class='${actionClass}'>${move.actionCost}</span></span>`;
        }
        const rangeClass = move.formulaFields?.range ? "xjzl-level-formula-result" : "";
        html += `<div style='${sSubInfo}'>
                    <span>${this.cleanRichText(item.name)} · ${levelLabel}</span>
                    <div style='display:flex; align-items:center;'>
                        ${actionHtml}
                        ${move.range ? `<span><i class='fas fa-ruler-horizontal'></i> <span class='${rangeClass}'>${move.range}</span></span>` : ''}
                    </div>
                 </div>`;

        // --- 消耗行 (根据 derivedData 或 move.cost) ---
        // 优先使用计算后的 currentCost，如果没有则使用基础 cost
        const cost = derivedData?.cost || move.currentCost || move.cost || {};
        if (cost.mp || cost.rage || cost.hp) {
            html += `<div style='display:flex; gap:10px; font-size:11px; margin-bottom:6px; background:rgba(255,255,255,0.05); padding:3px 5px; border-radius:3px;'>`;
            if (cost.mp) html += `<span style='color:#3498db'><i class='fas fa-tint'></i> ${cost.mp}</span>`;
            if (cost.rage) html += `<span style='color:#e74c3c'><i class='fas fa-fire'></i> ${cost.rage}</span>`;
            if (cost.hp) html += `<span style='color:#e91e63'><i class='fas fa-heart'></i> ${cost.hp}</span>`;
            html += `</div>`;
        }

        // --- 伤害与虚招预览 ---
        // 只要存在 damage 或 feint 中的任意一个，就渲染这一行
        if (derivedData && (derivedData.damage || derivedData.feint)) {
            // 使用 display:flex 和 gap 控制同一行的间距
            html += `<div style='display:flex; gap:12px; margin-bottom:6px; font-size:12px; font-family:Consolas; border-left: 2px solid #2ecc71; padding-left: 4px;'>`;

            // 渲染虚招 (如果存在)
            if (derivedData.feint) {
                // 获取虚招的本地化文本，如果没有则降级显示 "预计虚招"
                const feintLabel = game.i18n.localize("XJZL.Combat.FeintPreview") || "预计虚招";
                html += `<span style='color:#9b59b6;'><i class='fas fa-magic'></i> ${feintLabel}: ${derivedData.feint}</span>`;
            }

            // 渲染伤害 (如果存在)
            if (derivedData.damage) {
                html += `<span style='color:#2ecc71;'><i class='fas fa-fist-raised'></i> 预计伤害: ${derivedData.damage}</span>`;
            }

            html += `</div>`;
        }

        // --- 描述文本 ---
        if (move.description) {
            // 限制长度防止 HUD 遮挡太多屏幕，保留 120 字及公式结果颜色
            const desc = this.cleanFormulaDescription(move.description, 120);
            // white-space: pre-wrap 用于保留换行符
            html += `<div style='font-size:11px; color:#ccc; line-height:1.4; white-space: pre-wrap; margin-top:4px; border-top:1px dashed #444; padding-top:4px;'>${desc}</div>`;
        }

        // --- 自动化/机制说明 (蓝色框) ---
        if (move.automationNote) {
            const note = this.cleanRichText(move.automationNote);
            html += `<div style='margin-top:6px; font-size:10px; color:#81d4fa; background:rgba(41, 182, 246, 0.1); padding:3px; border-left:2px solid #29b6f6;'>
                        <i class='fas fa-robot'></i> ${note}
                     </div>`;
        }

        // --- 底部操作提示 ---
        html += `<hr style='border:0; border-top:1px solid #444; margin:6px 0;'>
                 <div style='display:flex; justify-content:space-between; font-size:10px; color:#777;'>
                    <span><i class='fas fa-mouse-pointer'></i> 左键出招</span>
                    <span><i class='fas fa-comment-dots'></i> 右键发送</span>
                 </div>`;

        html += `</div>`;
        return html;
    }

    /**
     * 通用物品 Tooltip 构建器 (消耗品/装备)
     */
    static _buildItemTooltip(item) {
        // 样式定义
        const sContainer = "text-align:left; min-width:200px; max-width:300px; font-family:var(--font-serif); font-size:13px;";
        const sHeader = "border-bottom:1px solid rgba(255,255,255,0.2); margin-bottom:6px; padding-bottom:4px; font-weight:bold; color:#fff; font-size:14px;";
        const sDesc = "font-size:11px; color:#ccc; line-height:1.5; white-space: pre-wrap; margin-top:4px;";
        // 显眼的自动化说明样式 (蓝色背景 + 左侧亮条)
        const sAuto = "margin-top:8px; font-size:11px; color:#81d4fa; background:rgba(41, 182, 246, 0.15); padding:5px; border-left:3px solid #29b6f6; line-height: 1.4;";

        let html = `<div style='${sContainer}'>`;

        // 1. 标题
        html += `<div style='${sHeader}'>
                    ${this.cleanRichText(item.name)}
                    ${item.system.quantity > 1 ? `<span style='float:right; font-size:11px; color:#aaa'>x${item.system.quantity}</span>` : ''}
                 </div>`;

        // 2. 描述 (不截断，保留换行)
        if (item.system.description) {
            const desc = this.cleanRichText(item.system.description);
            html += `<div style='${sDesc}'>${desc}</div>`;
        } else {
            html += `<div style='${sDesc}; font-style:italic; color:#666;'>暂无描述</div>`;
        }

        // 3. 自动化说明 (显眼且换行)
        if (item.system.automationNote) {
            const note = this.cleanRichText(item.system.automationNote);
            html += `<div style='${sAuto}'>
                        <strong style='display:block; margin-bottom:2px; color:#29b6f6;'><i class='fas fa-robot'></i> 自动化效果:</strong>
                        ${note}
                     </div>`;
        }

        // 4. 底部操作提示 (装备和消耗品稍有不同，这里做通用处理)
        const isEquip = item.type !== "consumable" && item.type !== "misc";
        const clickAction = isEquip ? "穿戴/脱下" : "使用";

        html += `<hr style='border:0; border-top:1px solid #444; margin:6px 0;'>
                 <div style='display:flex; justify-content:space-between; font-size:10px; color:#777;'>
                    <span><i class='fas fa-mouse-pointer'></i> 左键${clickAction}</span>
                    <span><i class='fas fa-comment-dots'></i> 右键发送</span>
                 </div>`;

        html += `</div>`;
        return html;
    }

    /**
     * 渲染 HUD 主逻辑
     * 负责准备 HTML 并将其插入到页面中
     */
    static async renderHUD() {
        const version = ++this.renderVersion;
        const { actor, token } = this.source || {};
        const old = document.getElementById("xjzl-player-hud");
        this.rememberPanel(old);
        if (!actor) {
            old?.remove();
            Hooks.callAll("xjzl.playerHudRendered", null);
            return;
        }

        const key = actor.uuid;
        const valid = () => {
            const live = this.source;
            return version === this.renderVersion && live?.actor === actor && live.token === token;
        };
        const focusedResourceInput = old?.dataset.source === key
            && old.contains(document.activeElement)
            && document.activeElement.matches?.(".res-input");
        if (focusedResourceInput) return;
        const hasFocusedResourceInput = () => old?.dataset.source === key
            && old.contains(document.activeElement)
            && document.activeElement.matches?.(".res-input");
        try {
            const data = await this.getData(actor, token);
            if (!valid()) return;
            if (hasFocusedResourceInput()) return;
            const html = await foundry.applications.handlebars.renderTemplate("modules/xjzl-token-hud/templates/hud-player.hbs", data);
            if (!valid()) return;
            if (hasFocusedResourceInput()) return;

            // 脱离页面解析并验证唯一根节点，避免意外的顶层元素参与 Foundry 的 flex 布局。
            const template = document.createElement("template");
            template.innerHTML = html;
            const hud = template.content.firstElementChild;
            if (template.content.childElementCount !== 1 || hud?.id !== "xjzl-player-hud"
                || hud.querySelectorAll(":scope > .hud-dock > .dock-category").length !== 4) {
                throw new Error("人物 HUD 模板结构不完整");
            }
            this.rememberPanel(old);
            hud.dataset.source = key;
            hud.dataset.layout = game.settings.get("xjzl-token-hud", "playerLayout");
            const fixed = game.settings.get("xjzl-token-hud", "fixedMovePanel");
            hud.classList.toggle("is-panel-fixed", fixed);
            const pin = hud.querySelector('[data-action="toggle-fixed-moves"]');
            pin.setAttribute("aria-pressed", String(fixed));
            pin.querySelector("span").textContent = fixed ? "已固定" : "固定";
            const state = this.panelStates.get(key) || {};
            const folded = old?.classList.contains("collapsed") ?? false;
            hud.classList.toggle("collapsed", folded);
            hud.querySelector(".toggle-hud-btn").setAttribute("aria-expanded", String(!folded));
            hud.querySelector(".buff-panel").classList.toggle("is-collapsed", !!state.buffClosed);
            hud.querySelector(".buff-toggle").setAttribute("aria-expanded", String(!state.buffClosed));
            for (const group of hud.querySelectorAll(".equip-group")) {
                const name = group.dataset.group || group.querySelector(".g-label").textContent;
                if (state.groups?.has(name)) group.classList.toggle("collapsed", state.groups.get(name));
            }

            const sameSource = old?.dataset.source === key;
            const focus = sameSource && old.contains(document.activeElement) ? document.activeElement : null;
            const field = focus?.matches("input") ? focus : null;
            const cursor = field && [field.selectionStart, field.selectionEnd];
            const focusList = focus?.closest(".scroll-area[data-list]")?.dataset.list;
            const focusScope = focusList ? `.scroll-area[data-list="${CSS.escape(focusList)}"] ` : "";
            const focusSelector = focus?.dataset.action
                ? focusScope + `[data-action="${CSS.escape(focus.dataset.action)}"]` + ["itemId", "moveId", "abilityIndex", "ref", "key", "type", "tab"]
                    .filter(name => focus.dataset[name] !== undefined)
                    .map(name => `[data-${name.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase())}="${CSS.escape(focus.dataset[name])}"]`).join("")
                : null;
            const focusCategoryIndex = focus?.closest(".dock-category")
                ? [...old.querySelectorAll(".dock-category")].indexOf(focus.closest(".dock-category"))
                : -1;
            const open = sameSource
                ? [...old.querySelectorAll(".dock-category")].findIndex(c => c.classList.contains("is-open"))
                : (state.openCategory ?? -1);
            this.activateListeners(hud, actor, token);
            this.filterMoves(hud, state.tab, state.search);
            const unpinned = old?.classList.contains("is-panel-fixed") && !fixed;
            const activeIndex = open === 0 && unpinned ? -1 : open;
            const category = hud.querySelectorAll(".dock-category")[activeIndex >= 0 ? activeIndex : fixed ? 0 : -1];
            category?.classList.add("is-open");
            category?.querySelector(".cat-btn").setAttribute("aria-expanded", "true");
            this.updateSafeArea(hud);
            const trackerOwned = this.claimTracker();
            const trackerElement = hud.querySelector(".hud-action-tracker");
            if (trackerElement) trackerElement.hidden = !trackerOwned;
            if (old) {
                old.dataset.replacing = "true";
                old.replaceWith(hud);
            }
            else document.body.append(hud);
            Hooks.callAll("xjzl.playerHudRendered", hud);

            if (field) {
                const input = field.dataset.target
                    ? hud.querySelector('.res-input[data-target="' + CSS.escape(field.dataset.target) + '"]')
                    : hud.querySelector(".move-search input");
                if (input) {
                    if (field.dataset.dirty) {
                        input.dataset.dirty = "true";
                        input.value = field.value;
                    }
                    input.focus({ preventScroll: true });
                    input.setSelectionRange(...cursor);
                }
            }
            else if (focusSelector) hud.querySelector(focusSelector)?.focus({ preventScroll: true });
            else if (focusCategoryIndex >= 0) hud.querySelectorAll(".dock-category")[focusCategoryIndex]?.querySelector(".cat-btn")?.focus({ preventScroll: true });
            hud.querySelectorAll(".scroll-area, .buff-list").forEach((el, i) => { el.scrollTop = state.scroll?.[i] || 0; });
        } catch (error) {
            if (!valid()) return;
            old?.remove();
            console.error("XJZL Token HUD | 人物界面渲染失败", error);
        }
    }

    /** 记住当前角色的浏览位置，不缓存任何尚未提交的资源值。 */
    static rememberPanel(hud) {
        if (!hud?.dataset.source) return;
        const groups = new Map([...hud.querySelectorAll(".equip-group")].map(group => [
            group.dataset.group || group.querySelector(".g-label").textContent, group.classList.contains("collapsed")
        ]));
        this.panelStates.set(hud.dataset.source, {
            groups, buffClosed: hud.querySelector(".buff-panel").classList.contains("is-collapsed"),
            openCategory: [...hud.querySelectorAll(".dock-category")].findIndex(category => category.classList.contains("is-open")),
            tab: hud.querySelector('.move-tabs [aria-selected="true"]')?.dataset.tab,
            search: hud.querySelector(".move-search input").value,
            scroll: [...hud.querySelectorAll(".scroll-area, .buff-list")].map(el => el.scrollTop)
        });
    }

    /** 统一处理全部和常用的搜索、分组与空态。 */
    static filterMoves(hud, tab = "pinned", search = "") {
        const query = search.trim().toLowerCase();
        hud.querySelector(".move-search input").value = search;
        hud.querySelectorAll(".move-tabs button").forEach(btn => btn.setAttribute("aria-selected", String(btn.dataset.tab === tab)));
        for (const list of hud.querySelectorAll("[data-list]")) {
            list.hidden = list.dataset.list !== tab;
            for (const entry of list.querySelectorAll("[data-search]")) {
                entry.hidden = !entry.dataset.search.toLowerCase().includes(query);
            }
            for (const section of list.querySelectorAll(".move-group")) {
                section.hidden = !section.querySelector("[data-search]:not([hidden])");
            }
            list.querySelector(".no-results").hidden = !query || !!list.querySelector("[data-search]:not([hidden])");
        }
    }

    /**
     * 数据准备核心方法
     * 从 Actor 和 Item 中提取 HUD 所需的所有状态
     */
    static async getData(actor, token) {
        const sys = actor.system;
        const res = sys.resources || {};
        const combat = sys.combat || {};

        // === A. 基础数值 (血量、内力、怒气) ===
        const isCreature = actor.type === "creature";
        const hp = isCreature ? (res.tili || res.hp || { value: 0, max: 1 }) : (res.hp || { value: 0, max: 1 });
        const mp = res.mp || { value: 0, max: 1 };
        const rage = res.rage || { value: 0 };
        const rageVal = Math.max(0, Math.min(10, rage.value));

        const hutiValue = res.huti || 0;
        const hutiPercent = hp.max ? Math.min(100, (hutiValue / hp.max) * 100) : 0;

        // 常用和全部共享同一次预览，避免置顶招式重复运行伤害计算。
        const tracker = game.xjzl?.api?.actionTracker;
        const actionState = tracker?.getActions?.(actor);
        const labels = { major: ["主", "主要动作"], minor: ["次", "次要动作"], reaction: ["反", "反应动作"], swift: ["简", "简要动作"] };
        const actions = actionState && tracker.setAction && tracker.setPresentationOwner
            ? Object.entries(labels).map(([key, [short, label]]) => ({ key, short, label, available: actionState[key] !== false }))
            : null;
        const turn = this.getTurn(token);
        if (turn) turn.majorAvailable = turn.canEnd && actionState?.major === true;
        const stored = actor.getFlag("xjzl-system", "pinnedMoves");
        const pins = new Set(Array.isArray(stored) ? stored : []);
        const catalog = new Map();
        const groups = [];
        for (const item of actor.itemTypes?.wuxue || []) {
            const entries = [];
            for (const move of item.system.moves || []) {
                const derived = item.calculateMoveDamage?.(move.id) || {};
                const cost = derived.cost || move.currentCost || move.cost || {};
                const primary = ["mp", "rage", "hp"].find(k => cost[k] > 0);
                const action = tracker?.normalizeCastAction?.(move.actionCost);
                const required = action === "charge" ? ["major", "minor"] : action === "full" ? Object.keys(labels) : [action];
                // 只提示默认施展动作的缺口，实际施展动作仍可在出招时调整。
                const spent = required.filter(key => actionState?.[key] === false).map(key => labels[key][1]);
                const actionHint = spent.length ? spent.join("、") + "已用，仍可出招" : "";
                const low = ["hp", "mp", "rage"].some(key => cost[key] > res[key]?.value);
                const requiresWeapon = Boolean(move.weaponType && move.weaponType !== "none");
                const weaponMismatch = requiresWeapon && derived.isWeaponMatch === false;
                const hint = [actionHint, low && "预计资源不足", weaponMismatch && "武器不匹配"].filter(Boolean).join(" · ");
                const ref = item.id + "." + move.id;
                const entry = {
                    ref, itemId: item.id, moveId: move.id, itemName: item.name, name: move.name,
                    img: item.img, type: move.isUltimate ? "ultimate" : move.type, pinned: pins.has(ref),
                    tooltip: this._buildMoveTooltip(item, move, derived) + (hint ? "<div>" + hint + "</div>" : ""),
                    action: labels[action]?.[0] || ({full:"全", charge:"蓄", free:"免"})[action] || move.actionCost?.[0],
                    amount: cost[primary], resource: ({mp:"内", rage:"怒", hp:"血"})[primary], actionHint,
                    limited: low || weaponMismatch,
                    stance: sys.martial?.stanceActive && sys.martial.stanceItemId === item.id && sys.martial.stance === move.id
                };
                entries.push(entry);
                catalog.set(ref, entry);
            }
            if (entries.length) groups.push({name: item.name, entries});
        }

        const abilities = [];
        for (const [index, ability] of (sys.abilities || []).entries()) {
            const checkEnabled = ability.check?.enabled === true;
            if (!ability.isAttack && !checkEnabled && !ability.directEffects?.length) continue;
            // 尝试获取本地化的伤害类型名称，获取不到默认显示"伤害"
            let dmgTypeName = "伤害";
            if (CONFIG.XJZL.damageTypes && CONFIG.XJZL.damageTypes[ability.damageType]) {
                // 如果是 i18n 键，可以加 game.i18n.localize，如果本身就是中文可以直接用
                dmgTypeName = game.i18n.localize(CONFIG.XJZL.damageTypes[ability.damageType]) || CONFIG.XJZL.damageTypes[ability.damageType];
            }

            // 检定摘要：豁免显示属性与 DC，对抗显示双方属性（与野兽卡摘要一致）
            let checkLine = "";
            if (checkEnabled) {
                const c = ability.check;
                const attrLabel = (key) => {
                    const k = CONFIG.XJZL.attributes[key] || CONFIG.XJZL.skills[key] || CONFIG.XJZL.arts[key] || key;
                    return game.i18n.localize(k);
                };
                if (c.mode === "contest") {
                    checkLine = `<div style='font-size:12px; color:#3c5a70; margin-bottom:4px;'><i class='fas fa-bolt'></i> 对抗: ${attrLabel(c.contest.attAttr)} vs ${attrLabel(c.contest.defAttr)}</div>`;
                } else {
                    checkLine = `<div style='font-size:12px; color:#3c5a70; margin-bottom:4px;'><i class='fas fa-shield-halved'></i> 豁免: ${attrLabel(c.save.attr)} DC ${c.save.dc}</div>`;
                }
            }

            // 这里的 HTML 属性全部使用单引号，防止与外层的双引号冲突！！！
            let tooltip = `<div style='text-align:left; min-width:160px; font-family:var(--font-serif); font-size:13px;'>
                <div style='border-bottom:1px solid rgba(255,255,255,0.2); margin-bottom:6px; padding-bottom:4px; font-weight:bold; color:#fff;'>${this.cleanRichText(ability.name)}</div>
                ${ability.isAttack ? `<div style='font-size:12px; color:#e74c3c; margin-bottom:4px;'><i class='fas fa-tint'></i> 预计${dmgTypeName}: ${ability.damage || 0}</div>` : ""}
                ${checkLine}
                <div style='font-size:11px; color:#aaa; line-height:1.4;'>${this.cleanRichText(ability.description) || "野兽基础攻击"}</div>
                <hr style='border:0; border-top:1px solid #444; margin:6px 0;'>
                <div style='font-size:10px; color:#777;'><i class='fas fa-mouse-pointer'></i> 左键使用（攻击、检定或施加状态）</div>
            </div>`;


            const ref = "Ability." + index;
            const entry = {
                ref, abilityIndex: index, isAbility: true, name: ability.name, itemName: "野兽特性",
                img: "modules/xjzl-token-hud/resource/creature-attack.png", type: "real", tooltip, pinned: pins.has(ref)
            };
            abilities.push(entry);
            catalog.set(ref, entry);
        }
        if (abilities.length) groups.push({ name: "野兽特性", entries: abilities });
        const shortcuts = [...pins].map(ref => catalog.get(ref)).filter(Boolean);

        // === C. 消耗品处理 (保持原有逻辑，稍作清洗) ===
        const processItem = (item) => {
            return {
                id: item.id,
                name: item.name,
                img: item.img,
                system: item.system,
                // 这里直接生成完整的 HTML tooltip
                tooltip: this._buildItemTooltip(item)
            };
        };
        const consumables = (actor.itemTypes?.consumable || []).map(processItem);

        // === D. 装备分组逻辑 ===
        const typeMapping = {
            weapon: { label: "武器", items: [] },
            head: { label: game.i18n.localize("XJZL.Armor.Type.Head") || "头饰", items: [] },
            top: { label: game.i18n.localize("XJZL.Armor.Type.Top") || "上衣", items: [] },
            bottom: { label: game.i18n.localize("XJZL.Armor.Type.Bottom") || "下装", items: [] },
            shoes: { label: game.i18n.localize("XJZL.Armor.Type.Shoes") || "鞋子", items: [] },
            necklace: { label: game.i18n.localize("XJZL.Armor.Type.Necklace") || "项链", items: [] },
            ring: { label: game.i18n.localize("XJZL.Armor.Type.Ring") || "戒指", items: [] },
            earring: { label: game.i18n.localize("XJZL.Armor.Type.Earring") || "耳环", items: [] },
            accessory: { label: game.i18n.localize("XJZL.Armor.Type.Accessory") || "饰品", items: [] },
            qizhen: { label: "奇珍", items: [] },
            other: { label: "其他装备", items: [] }
        };

        const allEquips = [
            ...(actor.itemTypes?.weapon || []),
            ...(actor.itemTypes?.armor || []),
            ...(actor.itemTypes?.qizhen || [])
        ];

        // 遍历所有装备并分类
        for (const item of allEquips) {
            const processed = processItem(item);
            if (item.type === "weapon") {
                typeMapping.weapon.items.push(processed);
            } else if (item.type === "qizhen") {
                typeMapping.qizhen.items.push(processed);
            } else if (item.type === "armor") {
                const subType = item.system.type;
                if (typeMapping[subType]) {
                    typeMapping[subType].items.push(processed);
                } else {
                    typeMapping.other.items.push(processed);
                }
            } else {
                typeMapping.other.items.push(processed);
            }
        }

        // 转换为数组供 HBS 遍历
        const equipmentGroups = Object.entries(typeMapping)
            .filter(([key, group]) => group.items.length > 0)
            .map(([key, group]) => ({
                key: key,
                label: group.label,
                items: group.items,
                isCollapsed: false
            }));

        // === E. 技能与属性分组 ===
        const skillGroupsStructure = [
            { key: "wuxing", skills: ["wuxue", "jianding", "bagua", "shili"] },
            { key: "liliang", skills: ["jiaoli", "zhengtuo", "paozhi", "qinbao"] },
            { key: "shenfa", skills: ["qianxing", "qiaoshou", "qinggong", "mashu"] },
            { key: "tipo", skills: ["renxing", "biqi", "rennai", "ningxue"] },
            { key: "neixi", skills: ["liaoshang", "chongxue", "lianxi", "duqi"] },
            { key: "qigan", skills: ["dianxue", "zhuizong", "tancha", "dongcha"] },
            { key: "shencai", skills: ["jiaoyi", "qiman", "shuofu", "dingli"] }
        ];

        const skillGroups = skillGroupsStructure.map(group => {
            const statKey = group.key;
            return {
                key: statKey,
                label: game.i18n.localize(`XJZL.Stats.${statKey.charAt(0).toUpperCase() + statKey.slice(1)}`),
                value: sys.stats?.[statKey]?.total || 0,
                skills: group.skills.map(skillKey => ({
                    key: skillKey,
                    label: game.i18n.localize(`XJZL.Skills.${skillKey.charAt(0).toUpperCase() + skillKey.slice(1)}`),
                    value: sys.skills?.[skillKey]?.total || 0
                }))
            };
        });

        // === F. 技艺分组 ===
        const learnedArts = [];
        for (const [key, artData] of Object.entries(sys.arts || {})) {
            if (artData.total > 0) {
                learnedArts.push({
                    key: key,
                    label: game.i18n.localize(`XJZL.Arts.${key.charAt(0).toUpperCase() + key.slice(1)}`),
                    value: artData.total || 0
                });
            }
        }

        // === G. 内功与架招状态 ===
        let neigongElement = "none";
        if (sys.martial?.active_neigong) {
            const ng = actor.items.get(sys.martial.active_neigong);
            if (ng) neigongElement = ng.system.element;
        }

        let stanceName = null;
        let stanceDesc = null;
        if (sys.martial?.stanceActive && sys.martial.stanceItemId) {
            const stItem = actor.items.get(sys.martial.stanceItemId);
            const stMove = stItem?.system.moves?.find(m => m.id === sys.martial.stance);
            if (stMove) {
                stanceName = stMove.name;
                // 复用新的 Tooltip 构建器来生成架招描述
                stanceDesc = this._buildMoveTooltip(stItem, stMove);
            }
        }

        const buffs = this._prepareBuffs(actor);

        // 返回所有数据
        return {
            actorImg: actor.img,
            neigongElement, stanceName, stanceDesc,
            hp, mp, rage, rageVal, hutiValue, hutiPercent,
            hpTarget: isCreature ? "system.resources.tili.value" : "system.resources.hp.value",
            canEditMp: !isCreature,
            hpPercent: hp.max ? Math.max(0, Math.min(100, hp.value / hp.max * 100)) : 0,
            mpPercent: mp.max ? Math.max(0, Math.min(100, mp.value / mp.max * 100)) : 0,
            rageDots: Array.from({ length: 10 }, (_, i) => ({ active: i < rageVal })),
            speed: combat.speedTotal || 0,
            buffs,

            shortcuts,          // 包含 rich html tooltip 的招式列表
            recent: (this.recentMoves.get(actor.uuid) || []).map(ref => catalog.get(ref)).filter(Boolean),
            groups, actorName: token?.name || actor.name,
            actions,
            turn,
            canUseTokenActions: Boolean(token),
            consumables,        // 消耗品
            equipmentGroups,    // 装备
            skillGroups,        // 技能
            learnedArts,        // 技艺

            isCollapsed: false
        };
    }

    /**
     * 构建状态 Tooltip 的分层 HTML，避免名称、叠层、时效和描述挤在一行。
     * 入参均已清洗或由模块生成，HTML 属性使用单引号以适配 data-tooltip-html 属性。
     * @param {string} name - 状态名称
     * @param {string} stackLabel - 叠层标签
     * @param {string} durationLabel - 时效标签
     * @param {string} description - 清洗后的状态描述
     * @returns {string} 可供 Foundry Tooltip 渲染的 HTML
     */
    static _buildBuffTooltip(name, stackLabel, durationLabel, description) {
        const title = this.cleanRichText(name || "状态") || "状态";
        const duration = this.cleanRichText(durationLabel || "持续中");
        const details = [
            stackLabel ? `<span class='xjzl-buff-tooltip__tag'>叠层 ${stackLabel}</span>` : "",
            !stackLabel
                ? `<span class='xjzl-buff-tooltip__tag xjzl-buff-tooltip__tag--duration'>时效 ${duration}</span>`
                : ""
        ].filter(Boolean).join("");
        const descriptionMarkup = description
            ? `<div class='xjzl-buff-tooltip__description'>${description}</div>`
            : "";

        return `<div class='xjzl-buff-tooltip'>
            <div class='xjzl-buff-tooltip__title'>${title}</div>
            <div class='xjzl-buff-tooltip__details'>${details}</div>
            ${descriptionMarkup}
        </div>`;
    }

    /**
     * 整理角色当前可见状态，供 HUD 胶囊区使用；时长只通过系统 V14 门面读取，返回值不修改 ActiveEffect。
     * @param {Actor} actor - 当前受控角色
     * @returns {Array<{name:string,img:string,stackLabel:string,durationLabel:string,tooltip:string}>}
     */
    static _prepareBuffs(actor) {
        const buffs = [];
        const effects = actor.appliedEffects || [];

        for (const effect of effects) {
            // appliedEffects 也包含物品转移的常驻效果；只纳入当前 Actor 直接持有的永久状态，
            // 避免把装备来源的被动效果重复显示在状态舱中。
            const isActorEffect = effect.parent?.documentName === "Actor";
            if (effect.disabled || !(effect.isTemporary || isActorEffect || effect.transfer === false)) continue;

            const duration = effect.duration;
            const isPermanent = !effect.isTemporary
                || (duration?.value == null && duration?.expiry == null);
            const durationValue = isPermanent
                ? ""
                : game.xjzl.api.effects.getDurationLabel(effect) || "";
            const durationLabel = isPermanent
                ? "无限"
                : durationValue ? `剩余 ${durationValue}` : "";

            const stacks = Number(effect.stacks || 1);
            const stackLabel = stacks > 1 ? `x${stacks}` : "";
            const description = this.cleanRichText(effect.description || "");
            const tooltip = this._buildBuffTooltip(effect.name, stackLabel, durationLabel, description);

            buffs.push({
                name: effect.name,
                img: effect.img || "icons/svg/aura.svg",
                stackLabel,
                durationLabel,
                tooltip
            });
        }

        return buffs;
    }

    /**
     * 计算原生技能栏的实际占用高度，并将人物 HUD 放在其上方。
     * @param {HTMLElement|null} hudEl - 当前人物 HUD 根节点
     */
    static updateSafeArea(hudEl) {
        if (!hudEl) return;

        const hotbar = document.getElementById("hotbar");
        if (!hotbar) {
            hudEl.style.setProperty("--xjzl-hud-bottom", "16px");
            return;
        }

        const rect = hotbar.getBoundingClientRect();
        const hotbarVisible = rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight;
        const bottomOffset = hotbarVisible
            ? Math.max(16, Math.round(window.innerHeight - rect.top + 10))
            : 16;

        hudEl.style.setProperty("--xjzl-hud-bottom", `${bottomOffset}px`);
    }

    /**
     * DOM 事件监听器绑定
     */
    static activateListeners(html, actor, token) {
        if (!html) return;
        const sourceStillCurrent = () => {
            const source = this.source;
            return source?.actor === actor && source.token === token && actor.isOwner;
        };
        const stillCurrent = () => {
            return html.isConnected && sourceStillCurrent();
        };
        const hasSafeSource = () => {
            if (stillCurrent() && token) return true;
            ui.notifications.warn("请先选中出招角色。");
            return false;
        };
        // 跨过人物区域进入浮层时留出时间。固定招式仅在离开其他分类后恢复。
        const categories = [...html.querySelectorAll(".dock-category")];
        let timer;
        const show = current => {
            window.clearTimeout(timer);
            for (const category of categories) {
                category.classList.toggle("is-open", category === current);
                category.querySelector(".cat-btn").setAttribute("aria-expanded", String(category === current));
            }
        };
        for (const category of categories) {
            const button = category.querySelector(".cat-btn");
            const leave = () => {
                window.clearTimeout(timer);
                timer = window.setTimeout(() => {
                    if (category.matches(":hover") || category.querySelector("input:focus")) return;
                    show(html.classList.contains("is-panel-fixed") ? categories[0] : null);
                }, 380);
            };
            category.addEventListener("pointerenter", () => {
                window.clearTimeout(timer);
                timer = window.setTimeout(() => show(category), 90);
            });
            category.addEventListener("pointerleave", leave);
            category.addEventListener("focusin", () => show(category));
            category.addEventListener("focusout", e => {
                if (!category.contains(e.relatedTarget)) leave();
            });
            button.addEventListener("click", () => show(category));
            category.addEventListener("keydown", event => {
                if (event.key !== "Escape" || event.isComposing) return;
                event.stopPropagation();
                button.focus({ preventScroll: true });
                show(null);
            });
        }
        html.querySelectorAll(".scroll-area, .buff-list").forEach(el => {
            el.addEventListener("wheel", event => event.stopPropagation());
        });

        html.querySelectorAll('[data-action="open-sheet"], [data-action="stop-stance"]').forEach(button => {
            button.addEventListener("keydown", event => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    button.click();
                }
            });
        });
        const paths = new Set(["system.resources.hp.value", "system.resources.mp.value", "system.resources.rage.value", "system.resources.huti"]);
        paths.add("system.resources.tili.value");
        html.querySelectorAll('input.res-input').forEach(input => {
            input.addEventListener("focus", () => input.select());
            input.addEventListener("input", () => { input.dataset.dirty = "true"; });
            input.addEventListener("blur", () => {
                if (!html.dataset.replacing && stillCurrent()) this.debouncedRender?.();
            });
            input.addEventListener("keydown", ev => {
                if (ev.isComposing) return;
                if (ev.key === "Enter") { ev.preventDefault(); ev.currentTarget.blur(); }
                if (ev.key === "Escape") {
                    ev.preventDefault();
                    ev.stopPropagation();
                    delete input.dataset.dirty;
                    input.value = String(foundry.utils.getProperty(actor, input.dataset.target) ?? "");
                    input.blur();
                }
            });
            // 只在失焦时提交一次。重绘后的 input 不一定再产生原生 change 事件。
            input.addEventListener("blur", async (ev) => {
                if (!input.dataset.dirty || !stillCurrent() || html.dataset.replacing) return;
                delete input.dataset.dirty;
                ev.preventDefault(); ev.stopPropagation();
                const field = ev.currentTarget;
                const target = field.dataset.target;
                const entered = field.value.trim();
                const current = Number(foundry.utils.getProperty(actor, target));
                if (!paths.has(target) || !Number.isSafeInteger(Number(entered)) || !Number.isFinite(current) || !/^[+-]?\d+$/.test(entered)) {
                    ui.notifications.warn("请输入整数、+增量或-减量。");
                    field.value = String(foundry.utils.getProperty(actor, target) ?? "");
                    return;
                }
                try {
                    field.readOnly = true;
                    const value = /^[+-]/.test(entered) ? { delta: Number(entered) } : Number(entered);
                    await actor.changeResources({ [target]: value }, { cause: "manualAdjustment", source: "tokenHUD" });
                } catch (error) {
                    ui.notifications.error("资源调整失败：" + error.message);
                    console.error("XJZL Token HUD | 资源调整失败", error);
                } finally {
                    field.readOnly = false;
                    field.value = String(foundry.utils.getProperty(actor, target) ?? "");
                }
            });
        });

        html.querySelectorAll('[data-action="toggle-action"]').forEach(button => {
            button.addEventListener("click", async event => {
                event.preventDefault(); event.stopPropagation();
                const tracker = game.xjzl?.api?.actionTracker;
                if (!tracker || !stillCurrent()) return;
                const actionType = event.currentTarget.dataset.type;
                const current = tracker.getActions(actor);
                if (!current) return;
                button.disabled = true;
                try { await tracker.setAction(actor, actionType, !current[actionType]); }
                catch (error) { ui.notifications.error("动作调整失败：" + error.message); }
                finally { button.disabled = false; }
            });
        });

        html.querySelector('[data-action="end-turn"]')?.addEventListener("click", async event => {
            event.preventDefault(); event.stopPropagation();
            if (this.endingTurn) return;
            const combat = game.combat;
            const button = event.currentTarget;
            const turn = this.getTurn(token);
            if (!stillCurrent() || !turn?.canEnd || turn.combatId !== button.dataset.combatId
                || turn.combatantId !== button.dataset.combatantId || turn.round !== Number(button.dataset.round)
                || turn.turn !== Number(button.dataset.turn)) {
                ui.notifications.warn("当前回合已变化，未推进战斗。");
                return;
            }
            this.endingTurn = true;
            button.disabled = true;
            try { await combat.nextTurn(); }
            catch (error) {
                ui.notifications.error(`结束回合失败：${error.message}`);
                console.error("XJZL Token HUD | 结束回合失败", error);
            } finally {
                this.endingTurn = false;
                button.disabled = false;
            }
        });

        html.querySelector('[data-action="toggle-fixed-moves"]')?.addEventListener("click", async event => {
            event.preventDefault(); event.stopPropagation();
            await game.settings.set("xjzl-token-hud", "fixedMovePanel", !game.settings.get("xjzl-token-hud", "fixedMovePanel"));
        });
        html.querySelectorAll('[data-action="move-tab"]').forEach(button => button.addEventListener("click", event => {
            event.preventDefault(); event.stopPropagation();
            this.filterMoves(html, event.currentTarget.dataset.tab, html.querySelector(".move-search input").value);
        }));
        html.querySelector('[data-action="search-moves"]').addEventListener("input", event => {
            this.filterMoves(html, html.querySelector('.move-tabs [aria-selected="true"]').dataset.tab, event.currentTarget.value);
        });
        html.querySelectorAll('[data-action="toggle-pin"]').forEach(button => button.addEventListener("click", async event => {
            event.preventDefault(); event.stopPropagation();
            if (!stillCurrent()) return;
            const key = button.dataset.ref;
            button.disabled = true;
            const previous = this.pinQueues.get(actor.uuid) || Promise.resolve();
            const update = async () => {
                if (!sourceStillCurrent()) return;
                const stored = actor.getFlag("xjzl-system", "pinnedMoves");
                const current = Array.isArray(stored) ? stored : [];
                const next = current.includes(key) ? current.filter(entry => entry !== key) : [...current, key];
                await actor.setFlag("xjzl-system", "pinnedMoves", next);
            };
            const operation = previous.then(update, update);
            this.pinQueues.set(actor.uuid, operation);
            try { await operation; }
            catch (error) { ui.notifications.error("更新常用招式失败：" + error.message); }
            finally {
                if (this.pinQueues.get(actor.uuid) === operation) this.pinQueues.delete(actor.uuid);
                button.disabled = false;
            }
        }));

        // 1. 打开完整角色卡
        html.querySelector('[data-action="open-sheet"]')?.addEventListener("click", (ev) => {
            ev.preventDefault(); actor.sheet.render(true);
        });

        // 状态胶囊和空态徽记都打开系统原生状态盘，确保 HUD 与角色卡使用同一套状态操作。
        html.querySelectorAll('[data-action="open-status-picker"]').forEach(el => {
            const openPicker = (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (stillCurrent()) void this.openStatusPicker(actor, sourceStillCurrent);
            };
            el.addEventListener("click", openPicker);
            el.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter" || ev.key === " ") openPicker(ev);
            });
        });

        // 状态列表独立折叠；保留标题和状态数量，避免收起后右侧失去可识别的入口。
        const buffToggle = html.querySelector('[data-action="toggle-buffs"]');
        if (buffToggle) {
            buffToggle.addEventListener("click", (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                const panel = buffToggle.closest(".buff-panel");
                const isCollapsed = panel?.classList.toggle("is-collapsed") ?? false;
                buffToggle.setAttribute("aria-expanded", String(!isCollapsed));
            });
        }

        // 2. 属性/技能/技艺检定
        html.querySelectorAll('[data-action="roll-stat"]').forEach(el => {
            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                const key = ev.currentTarget.dataset.key;
                if (key && stillCurrent()) await actor.rollAttributeTest(key);
            });
        });

        // 3. 招式操作 (左键: 出招 | 右键: 发送详情)
        html.querySelectorAll('[data-action="use-move"]').forEach(el => {
            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!hasSafeSource()) return;
                const { itemId, moveId } = ev.currentTarget.dataset;
                const item = actor.items.get(itemId);
                if (item) await item.roll(moveId);
            });
            el.addEventListener("contextmenu", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                const { itemId, moveId } = ev.currentTarget.dataset;
                const item = actor.items.get(itemId);
                if (item) await item.postMoveToChat(moveId);
            });
        });

        // 野兽特性操作 (只需左键使用；攻击与豁免/对抗检定的一体化流程由系统侧
        // XJZLActor.useCreatureAbility 统一处理，HUD 不再单独调 rollBasicAttack)
        html.querySelectorAll('[data-action="use-ability"]').forEach(el => {
            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!hasSafeSource()) return;

                const index = ev.currentTarget.dataset.abilityIndex;

                if (typeof actor.useCreatureAbility === "function") {
                    await actor.useCreatureAbility(parseInt(index));
                } else {
                    // 兼容旧版系统：退回纯攻击发起
                    const ability = actor.system.abilities[index];
                    if (ability) {
                        await actor.rollBasicAttack({
                            isCreatureAttack: true,
                            baseDamage: ability.damage || 0,
                            damageType: ability.damageType || "waigong",
                            defaultDamageType: ability.damageType || "waigong",
                            damageTypes: CONFIG.XJZL.damageTypes,
                            label: ability.name || "野兽攻击"
                        });
                    }
                }
            });
        });

        // 4. 物品操作 (左键: 使用 | 右键: 发送)
        html.querySelectorAll('[data-action="use-item"]').forEach(el => {
            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!hasSafeSource()) return;
                const itemId = ev.currentTarget.dataset.itemId;
                const item = actor.items.get(itemId);
                if (item) await item.use();
            });
            el.addEventListener("contextmenu", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                const itemId = ev.currentTarget.dataset.itemId;
                const item = actor.items.get(itemId);
                if (item) await item.postToChat();
            });
        });

        // 5. 装备操作 (左键: 穿脱/选穴位 | 右键: 发送)
        html.querySelectorAll('[data-action="toggle-equip"]').forEach(el => {
            el.addEventListener("contextmenu", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!stillCurrent()) return;
                const itemId = ev.currentTarget.dataset.itemId;
                const item = actor.items.get(itemId);
                if (item) await item.postToChat();
            });

            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!stillCurrent()) return;
                const itemId = ev.currentTarget.dataset.itemId;
                const item = actor.items.get(itemId);
                if (!item) return;

                // 简单的穿脱
                if (item.system.equipped) {
                    return await item.toggleEquip();
                }

                // 奇珍特殊处理：需要选择穴位
                if (item.type === "qizhen") {
                    const availableSlots = actor.getAvailableAcupoints();
                    if (!availableSlots || availableSlots.length === 0) {
                        return ui.notifications.warn("没有可用的已打通穴位。");
                    }

                    const content = `
                    <div class="form-group">
                        <label>选择放入穴位:</label>
                        <div class="form-fields">
                            <select name="acupoint" style="width: 100%; min-width: 250px; height: 30px; font-size: 1.1em; color: var(--color-text-primary);">
                                ${availableSlots.map(slot => `<option value="${slot.key}">${slot.label}</option>`).join("")}
                            </select>
                        </div>
                    </div>`;
                    try {
                        const acupoint = await foundry.applications.api.DialogV2.prompt({
                            window: { title: `装备: ${this.cleanRichText(item.name)}`, icon: "fas fa-gem" },
                            content: content,
                            ok: {
                                label: "放入",
                                callback: (event, button) => new FormData(button.form).get("acupoint")
                            }
                        });
                        if (acupoint && sourceStillCurrent() && actor.items.get(itemId) === item) await item.toggleEquip(acupoint);
                    } catch (e) { /* Cancelled */ }
                } else {
                    await item.toggleEquip();
                }
            });
        });

        // 6. 停止架招
        const stanceBtn = html.querySelector('[data-action="stop-stance"]');
        if (stanceBtn) {
            stanceBtn.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (hasSafeSource()) await actor.stopStance();
            });
        }

        // 7. 折叠 HUD 主体
        const toggleBtn = html.querySelector('[data-action="toggle-collapse"]');
        if (toggleBtn) {
            toggleBtn.addEventListener("click", (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                const isCollapsed = html.classList.toggle("collapsed");
                toggleBtn.setAttribute("aria-expanded", String(!isCollapsed));
                Hooks.callAll("xjzl.playerHudRendered", html);
            });
        }

        // 8. 内部组折叠 (装备组、技能组)
        html.querySelectorAll('.group-header').forEach(header => {
            header.addEventListener("click", (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                // 如果点击的是左侧的“检定”区域，不要折叠
                if (ev.target.closest('.header-left')) return;

                const group = header.closest('.equip-group');
                group.classList.toggle('collapsed');
            });
        });

        // 9. 普通攻击
        html.querySelectorAll('[data-action="roll-basic-attack"]').forEach(el => {
            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!hasSafeSource()) return;
                await actor.rollBasicAttack(); // 调用 Actor 方法
            });
        });

        // 10. 趁虚而入
        html.querySelectorAll('[data-action="roll-opp-attack"]').forEach(el => {
            el.addEventListener("click", async (ev) => {
                ev.preventDefault(); ev.stopPropagation();
                if (!hasSafeSource()) return;
                await actor.rollBasicAttack({ mode: "opportunity" }); // 调用 Actor 方法
            });
        });
    }
}
