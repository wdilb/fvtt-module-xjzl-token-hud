/**
 * 将当前用户有权处理的聊天卡行动呈现在人物 HUD 旁。
 * 所有摘要和操作均经 xjzl-system 的受限 chatActions API；本模块不读取结算 flags。
 */
export class ChatActionsHUD {
    static initialized = false;
    static targetSelecting = false;
    static targetSelectionUnsubscribe = null;
    static renderVersion = 0;
    static entries = new Map();
    static busy = new Set();
    static activeId = null;
    static refreshes = new Map();
    static completionTimers = new Map();
    static expanded = false;

    /** 只接收本次会话的新卡。原卡更新时同步同一条操作，不回放旧战斗。 */
    static init() {
        if (this.initialized) return;
        this.initialized = true;
        Hooks.on("createChatMessage", message => this.refresh(message.id, true));
        Hooks.on("updateChatMessage", message => this.refresh(message.id));
        Hooks.on("deleteChatMessage", message => {
            this.remove(message.id);
            // 看破依赖出招原卡，私密来源由系统复核，HUD 只查询当前看破待办。
            for (const [id, entry] of this.entries) {
                if (!entry.completed && entry.snapshot.type === "defense-request") void this.refresh(id);
            }
        });
        // 所有权或绑定变化后，仅复核当前仍显示的请求，不回放历史消息。
        Hooks.on("updateActor", (_actor, changes) => {
            if (changes.ownership) this.refreshVisible();
        });
        Hooks.on("updateUser", (user, changes) => {
            if (user.id === game.user.id && "character" in changes) this.refreshVisible();
        });
        Hooks.on("xjzl.targetSelectionReady", api => this.bindTargetSelection(api));
        this.bindTargetSelection(game.xjzl?.api?.targetSelection);
        Hooks.on("xjzl.playerHudRendered", () => {
            const root = document.getElementById("xjzl-chat-actions-hud");
            this.updateTurnCount();
            if (!root) return;
            if (!this.collapsed) this.expanded = false;
            if (root.classList.contains("is-condensed") !== (this.targetSelecting || (this.collapsed && !this.expanded))) this.render();
            else this.updateLayout();
        });
        Hooks.on("collapseSidebar", () => this.updateLayout());
        Hooks.on("renderHotbar", () => this.updateLayout());
        window.addEventListener("resize", () => this.updateLayout());
    }

    static refreshVisible() {
        for (const id of this.entries.keys()) void this.refresh(id);
    }

    /** 瞄准和编辑只保留待办数，结束后恢复原卡。 */
    static bindTargetSelection(api) {
        this.targetSelectionUnsubscribe?.();
        this.targetSelectionUnsubscribe = api?.subscribe?.(snapshot => {
            const selecting = !!snapshot;
            if (this.targetSelecting === selecting) return;
            this.targetSelecting = selecting;
            this.render();
        });
    }

    /** 关闭或删除后不再接续更新。连续消息写入只展示最新一次查询结果。 */
    static async refresh(messageId, created = false) {
        const api = game.xjzl?.api?.chatActions;
        if (!messageId || !api?.get || !api.execute) return;
        if (!created && !this.entries.has(messageId) && !this.refreshes.has(messageId)) return;
        const request = api.get(messageId);
        this.refreshes.set(messageId, request);
        try {
            const snapshot = await request;
            if (this.refreshes.get(messageId) !== request) return;
            if (!snapshot) return this.remove(messageId);

            // 撤回不是下一项待办。只短显本人结算的结果，不让 GM 接收所有玩家的撤回卡。
            const undoCard = ["damage-card", "healing-card"].includes(snapshot.type);
            if (undoCard && !game.messages.get(messageId)?.isAuthor) return this.remove(messageId);
            // 本方已投、仅等另一方时短显去向，立即让出操作位给下一张可投的卡。
            // 只收起本机提示，双方投骰与后果仍由原卡独立结算。
            const waiting = snapshot.type === "contest-request" && snapshot.status === "inProgress"
                && !snapshot.actions.length && snapshot.progress?.completed === 1;
            const completed = waiting || snapshot.status === "completed" || undoCard
                || snapshot.actions.length > 0 && snapshot.actions.every(option => option.action === "refundCost");
            if (completed && !created && !this.entries.has(messageId)) return;
            // 伤害卡只为原行动补充撤回入口，不能额外占一页。独立工具卡仍可单独反馈。
            const parent = undoCard && snapshot.originMessageId;
            if (parent && !this.entries.has(parent)) return this.remove(messageId);
            if (!parent && completed) {
                for (const [id, entry] of this.entries) {
                    if (id !== messageId && entry.completed && !entry.parent) this.remove(id);
                }
            }
            window.clearTimeout(this.completionTimers.get(messageId));
            this.completionTimers.delete(messageId);
            this.entries.set(messageId, { snapshot, completed, waiting, parent });
            if (completed && !parent) this.scheduleDismiss(messageId);
            this.render();
        } catch (error) {
            console.error("XJZL Token HUD | 刷新聊天行动失败", error);
            const current = this.entries.get(messageId);
            if (current && this.refreshes.get(messageId) === request) {
                current.error = error.message || "状态读取失败";
                this.render();
            }
        } finally {
            if (this.refreshes.get(messageId) === request) this.refreshes.delete(messageId);
        }
    }

    /** 结果短显，操作更多菜单时暂停收起，待办没有倒计时。 */
    static scheduleDismiss(messageId) {
        const entry = this.entries.get(messageId);
        if (!entry?.completed || entry.parent) return;
        window.clearTimeout(this.completionTimers.get(messageId));
        const timer = window.setTimeout(() => {
            const root = document.getElementById("xjzl-chat-actions-hud");
            if (root?.querySelector("details[open]") && [root.dataset.messageId, root.dataset.resultId].includes(messageId)) return;
            this.remove(messageId);
        }, entry.waiting ? 3000 : 4500);
        this.completionTimers.set(messageId, timer);
    }

    static remove(messageId) {
        this.refreshes.delete(messageId);
        window.clearTimeout(this.completionTimers.get(messageId));
        this.completionTimers.delete(messageId);
        if (!this.entries.delete(messageId)) return;
        for (const [id, entry] of this.entries) {
            if (entry.parent === messageId) this.entries.delete(id);
        }
        if (this.activeId === messageId) this.activeId = null;
        this.render();
    }

    static get visibleEntries() {
        return [...this.entries.values()].filter(entry => !entry.parent).sort((a, b) => Number(a.completed) - Number(b.completed)
            || game.messages.get(a.snapshot.messageId)?.timestamp - game.messages.get(b.snapshot.messageId)?.timestamp);
    }

    static get collapsed() {
        return document.getElementById("xjzl-player-hud")?.classList.contains("collapsed") ?? false;
    }

    /** 换回合前只提示未处理数量，不阻止玩家推进。 */
    static updateTurnCount() {
        const end = document.querySelector('#xjzl-player-hud [data-action="end-turn"]');
        if (!end) return;
        const count = [...this.entries.values()].filter(entry => !entry.completed).length;
        if (count) end.dataset.pending = String(count);
        else delete end.dataset.pending;
    }

    /** 只更新临时行动区，保留仍在处理的卡片与键盘焦点。 */
    static render() {
        this.updateTurnCount();
        const version = ++this.renderVersion;
        const api = game.xjzl?.api?.chatActions;
        const all = this.visibleEntries;
        const pending = all.filter(entry => !entry.completed);
        const condensed = this.targetSelecting || (this.collapsed && !this.expanded);
        const entries = pending.length || condensed ? pending : all.slice(-1);
        let root = document.getElementById("xjzl-chat-actions-hud");
        const focused = root?.contains(document.activeElement) ? document.activeElement : null;
        const focusKey = focused?.dataset.action ? {
            action: focused.dataset.action, name: focused.dataset.actionName, intent: focused.dataset.intent, role: focused.dataset.role, cardId: focused.dataset.cardId
        } : null;
        if (!api || !entries.length) {
            this.expanded = false;
            root?.remove();
            return;
        }
        let index = entries.findIndex(entry => entry.snapshot.messageId === this.activeId);
        if (index < 0) index = 0;
        const entry = entries[index];
        this.activeId = entry.snapshot.messageId;
        const snapshot = entry.snapshot;
        const request = ["defense-request", "save-request", "contest-request"].includes(snapshot.type);
        const roundDetails = entry.completed ? [] : this.feintRoundDetails(snapshot.result);
        // 只提示已发出且尚未回齐的虚招请求，提前结算仍由系统确认。
        const awaitingFeint = snapshot.status === "inProgress" && roundDetails.length > 0
            && snapshot.progress?.completed < snapshot.progress?.total;
        const actionButtons = snapshot.actions.map(option => ({
            ...option,
            earlyDamage: awaitingFeint && option.action === "applyDamage" && option.intent === "default",
            label: this.actionLabel(option, snapshot),
            busy: this.busy.has(`${snapshot.messageId}:${option.action}:${option.role || ""}`)
        }));
        // 最近一条结果与当前待办共用菜单，撤回按钮始终绑定原卡。
        const recent = pending.length && !condensed ? all.find(item => item.completed) : null;
        const result = recent?.snapshot;
        const resultLabel = result && [result.title, result.targetNames.join("、"),
            recent.waiting ? this.statusLabel(result) : this.resultLabel(result)].filter(Boolean).join(" · ");
        const more = actionButtons.filter(button => button.intent !== "default" || button.action === "refundCost" || entry.completed);
        for (const { snapshot: card, parent } of this.entries.values()) {
            const panelId = parent || card.messageId;
            const previous = panelId === result?.messageId;
            if (!previous && parent !== snapshot.messageId) continue;
            for (const option of card.actions) more.push({
                ...option, cardId: card.messageId, panelId,
                label: [previous && result.title, this.actionLabel(option, card), card.targetNames[0]].filter(Boolean).join(" · "),
                busy: this.busy.has(card.messageId + ":" + option.action + ":")
            });
        }
        const data = {
            icon: entry.waiting ? "hourglass-half" : "check",
            heading: request ? "应对" : "出招",
            title: snapshot.title || "战斗行动",
            source: snapshot.sourceName,
            targets: snapshot.targetNames.map((name, i) => ({ name, hit: snapshot.hitSummary?.[i] })),
            index: `第 ${index + 1} 条 / 共 ${entries.length} 条`,
            count: String(entries.filter(item => !item.completed).length),
            hasMany: entries.length > 1,
            status: entry.completed && !entry.waiting ? this.resultLabel(snapshot) : this.statusLabel(snapshot),
            actions: entry.completed ? [] : actionButtons.filter(button => button.intent === "default" && button.action !== "refundCost"),
            more,
            resultId: result?.messageId,
            resultLabel,
            finished: entry.completed,
            showStatus: entry.completed || !!snapshot.contest || snapshot.status !== "pending" || !actionButtons.length,
            manualDamage: actionButtons.some(button => button.intent === "manualDamage"),
            messageId: snapshot.messageId,
            undoWarning: more.some(button => ["refundCost", "undoDamage", "undoHealing"].includes(button.action)),
            error: entry.error || "",
            roundDetails,
            awaitingFeint,
            progress: snapshot.progress,
            condensed,
            targeting: this.targetSelecting,
            hasTargets: (snapshot.targetNames || []).length > 0
        };
        void foundry.applications.handlebars.renderTemplate("modules/xjzl-token-hud/templates/hud-chat-actions.hbs", data)
            .then(html => {
                if (version !== this.renderVersion || this.activeId !== snapshot.messageId || !this.entries.has(snapshot.messageId)) return;
                const template = document.createElement("template");
                template.innerHTML = html;
                const nextRoot = template.content.firstElementChild;
                if (template.content.childElementCount !== 1 || nextRoot?.id !== "xjzl-chat-actions-hud") {
                    throw new Error("聊天行动 HUD 模板结构不完整");
                }
                this.activate(nextRoot, entries);
                root = document.getElementById("xjzl-chat-actions-hud");
                if (root?.dataset.messageId === snapshot.messageId && root.querySelector("details[open]")) {
                    const more = nextRoot.querySelector("details");
                    if (more) more.open = true;
                }
                if (root) root.replaceWith(nextRoot);
                else document.body.append(nextRoot);
                if (focusKey && root?.dataset.messageId === snapshot.messageId && document.activeElement === document.body) {
                    const nextFocus = [...nextRoot.querySelectorAll("[data-action]")].find(element =>
                        element.dataset.action === focusKey.action && element.dataset.actionName === focusKey.name
                        && element.dataset.intent === focusKey.intent && element.dataset.role === focusKey.role && element.dataset.cardId === focusKey.cardId
                    );
                    nextFocus?.focus({ preventScroll: true });
                }
                this.updateLayout();
            })
            .catch(error => console.error("XJZL Token HUD | 聊天行动界面渲染失败", error));
    }

    /** 展示系统摘要中的虚招目标与逐轮结果，不推断缺失轮次。 */
    static feintRoundDetails(result) {
        if (!Array.isArray(result)) return [];
        return result.filter(entry => Array.isArray(entry.rounds)).map((entry, index) => {
            const target = entry.targetUuid ? globalThis.fromUuidSync?.(entry.targetUuid) : null;
            return {
                targetName: target?.name || target?.actor?.name || `目标 ${index + 1}`,
                rounds: entry.rounds.map((value, round) => ({
                    number: round + 1,
                    label: value === "resisted" ? "看破成功" : value === "broken" ? "看破失败" : value ? "已响应" : "等待响应"
                }))
            };
        });
    }
    /** 一人代控双方时也要能直接区分本次投骰的角色和属性。 */
    static actionLabel(option, snapshot) {
        if (option.action === "rollContest" && option.intent === "default") {
            const side = option.role === "attacker" ? "发起方" : "应对方";
            return side + " · 掷" + (snapshot.contest?.[option.role]?.label || "对抗");
        }
        const labels = {
            rollDefendFeint: { default: "看破" },
            rollSave: { default: "掷豁免", autoFail: "直接失败", manualInput: "手输结果" },
            rollContest: { autoFail: option.role === "attacker" ? "发起方直接失败" : "应对方直接失败", manualInput: option.role === "attacker" ? "手输发起方结果" : "手输应对方结果" },
            rollFeintContest: { default: "发起虚招对抗", temporaryBonus: "临时虚招加值" },
            applyDamage: { default: "应用伤害", manualDamage: "对当前瞄准目标手动结算" },
            applyHeal: { default: "应用治疗/效果" },
            refundCost: { default: "撤回消耗" },
            undoDamage: { default: "撤回伤害" },
            undoHealing: { default: "撤回治疗" },
            reviewContest: { default: "核对并关闭" }
        };
        return labels[option.action]?.[option.intent || "default"] || "处理原卡操作";
    }

    /** 每张对抗卡的进度只表示该目标的双方投骰，不表示群体目标总数。 */
    static statusLabel(snapshot) {
        if (snapshot.contest && snapshot.status !== "unknown") {
            const { attacker, defender } = snapshot.contest;
            if (attacker.rolled && defender.rolled) return "双方已投 · 等待结算";
            if (!attacker.rolled && !defender.rolled) return "双方待投";
            const name = attacker.rolled ? snapshot.targetNames[0] || "应对方" : snapshot.sourceName || "发起方";
            return snapshot.actions.length ? name + " 待投" : "已投 · 等待 " + name;
        }
        const labels = { pending: "待处理", inProgress: "等待响应", unknown: "需要核对", completed: "已完成 · 可撤回" };
        return `${labels[snapshot.status] || "待处理"}${snapshot.progress ? ` · ${snapshot.progress.completed}/${snapshot.progress.total}` : ""}`;
    }

    static resultLabel(snapshot) {
        if (snapshot.type === "damage-card" && snapshot.result !== "undone") return "伤害已结算";
        if (snapshot.type === "healing-card" && snapshot.result !== "undone") return "治疗已结算";
        const result = { resisted: "看破成功", broken: "看破失败", success: "豁免成功", failure: "豁免失败", attacker: "发起方胜", defender: "应对方胜", undone: "结算已撤回", costRefunded: "出招消耗已返还" }[snapshot.result];
        return result || "已结算";
    }

    static activate(root, entries) {
        // 异步换卡期间，旧按钮始终只对应其渲染时的消息。
        const messageId = root.dataset.messageId;
        root.querySelector('[data-action="previous"]')?.addEventListener("click", () => this.step(entries, -1));
        root.querySelector('[data-action="next"]')?.addEventListener("click", () => this.step(entries, 1));
        root.querySelector('[data-action="dismiss"]')?.addEventListener("click", () => {
            this.remove(messageId);
        });
        root.querySelector('[data-action="expand"]')?.addEventListener("click", () => {
            this.expanded = true;
            this.render();
        });
        root.querySelector('[data-action="open-message"]')?.addEventListener("click", () => void this.openMessage(messageId));
        root.querySelectorAll(".chat-targets, .chat-action-rounds, .chat-options").forEach(list => {
            list.addEventListener("wheel", event => event.stopPropagation());
        });
        root.querySelector("details")?.addEventListener("toggle", () => this.scheduleDismiss(root.dataset.resultId || messageId));
        root.querySelectorAll('[data-action="execute"]').forEach(button => button.addEventListener("click", event => void this.execute(messageId, button, event)));
        root.querySelector('[data-action="refresh"]')?.addEventListener("click", () => void this.refresh(messageId));
    }

    static step(entries, offset) {
        const index = entries.findIndex(entry => entry.snapshot.messageId === this.activeId);
        this.activeId = entries[(index + offset + entries.length) % entries.length]?.snapshot.messageId || null;
        this.render();
    }

    static async execute(panelId, button, event) {
        if (panelId !== this.activeId || this.targetSelecting) return;
        panelId = button.dataset.panelId || panelId;
        const messageId = button.dataset.cardId || panelId;
        const entry = this.entries.get(messageId);
        const request = { action: button.dataset.actionName, intent: button.dataset.intent || "default" };
        if (button.dataset.role) request.role = button.dataset.role;
        if (request.intent === "default" && (event.shiftKey || event.ctrlKey)) {
            const intent = event.shiftKey ? ({ applyDamage: "manualDamage", rollFeintContest: "temporaryBonus" }[request.action] || "autoFail") : "manualInput";
            if (entry?.snapshot.actions.some(option => option.action === request.action && option.role === request.role && option.intent === intent)) request.intent = intent;
        }
        const busyKey = `${messageId}:${request.action}:${request.role || ""}`;
        if (!entry || (entry.parent || messageId) !== panelId || this.busy.has(busyKey)) return;
        const api = game.xjzl?.api?.chatActions;
        window.clearTimeout(this.completionTimers.get(panelId));
        this.busy.add(busyKey);
        this.render();
        try {
            // 系统执行入口已按最新消息复核操作、意图和权限。
            const result = await api.execute(messageId, request);
            if (result.status === "rejected") ui.notifications.warn("该操作已失效，请核对原卡。");
            await this.refresh(messageId);
        } catch (error) {
            console.error("XJZL Token HUD | 执行聊天行动失败", error);
            ui.notifications.error(`行动失败：${error.message}。请刷新状态或从原聊天卡继续处理。`);
            await this.refresh(messageId);
            const current = this.entries.get(panelId);
            if (current) {
                current.error = error.message || "操作失败";
                this.render();
            }
        } finally {
            this.busy.delete(busyKey);
            this.scheduleDismiss(panelId);
            this.render();
        }
    }

    static async openMessage(messageId) {
        const message = game.messages.get(messageId);
        if (!message) return ui.notifications.warn("原聊天卡已不存在。");
        const sidebar = ui.sidebar;
        sidebar?.changeTab?.("chat", "primary");
        sidebar?.expand?.();
        const log = ui.chat;
        const batchSize = CONFIG.ChatMessage.batchSize || 100;
        for (let i = 0; i < game.messages.contents.length / batchSize + 1; i++) {
            let element = log?.element?.querySelector?.(`.message[data-message-id="${CSS.escape(messageId)}"]`);
            if (element) {
                element.scrollIntoView({ block: "center", behavior: "smooth" });
                element.classList.add("xjzl-chat-action-focus");
                window.setTimeout(() => element.classList.remove("xjzl-chat-action-focus"), 1800);
                return;
            }
            if (!log?.renderBatch) break;
            await log.renderBatch(batchSize);
        }
        ui.notifications.info("已打开聊天记录。请在记录中查找这张原卡。");
    }

    static updateLayout() {
        const root = document.getElementById("xjzl-chat-actions-hud");
        if (!root) return;
        const hotbar = document.getElementById("hotbar");
        const rect = hotbar?.getBoundingClientRect();
        const hotbarVisible = rect && rect.width > 0 && rect.height > 0 && rect.top < window.innerHeight;
        const base = hotbarVisible ? Math.max(16, Math.round(window.innerHeight - rect.top + 10)) : 16;
        const playerHud = document.getElementById("xjzl-player-hud");
        // 回合浮签和架招随人物台缩放，行动框在独立图层，预留相应的顶部空间。
        const bounds = playerHud?.getBoundingClientRect();
        const scale = playerHud?.offsetHeight ? bounds.height / playerHud.offsetHeight : 1;
        const raised = bounds ? Math.round(window.innerHeight - bounds.top + (this.collapsed ? 10 : 60 * scale)) : 0;
        const center = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--xjzl-player-hud-center")) || window.innerWidth / 2;
        root.style.maxWidth = Math.min(620, 2 * center - 24) + "px";
        root.style.bottom = `${Math.max(base, raised)}px`;
    }
}
