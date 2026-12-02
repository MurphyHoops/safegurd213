// 🔒 LOCKED_MODULE: 模块 1 [多级阶梯式变量保底平仓 & 常规止盈规则]
// @LOCKED: 严格原子化锁定。未经用户明确下达的专属指令，严禁擅自触碰、修改、重构或变动任何算法与流转逻辑。

import { Position, ConventionalSettings, PositionSide } from '../../../types';

// 作用域级开关切换时间戳（初始化为 0，确保页面刷新/重启后不会误判为刚切换开关）
let globalTrailingLastToggledAt = 0;
const symbolTrailingLastToggledAt = new Map<string, number>();

function normalizeSymbolKey(symbol?: string): string {
    return (symbol || '').replace(/USDT$/i, '').trim().toUpperCase();
}

function getLastRelevantToggleAt(symbol?: string): number {
    const symKey = normalizeSymbolKey(symbol);
    const symToggledAt = symKey ? (symbolTrailingLastToggledAt.get(symKey) || 0) : 0;
    return Math.max(globalTrailingLastToggledAt, symToggledAt);
}

/**
 * 当“阶梯式变量托底平仓”或其上级开关（全局止盈/单币托管/常规止盈）在界面切换时调用。
 * - 传入 symbol 时仅作用于该币种，严禁误伤其他持仓已记录的最高盈利。
 * - 不传 symbol 时视为全局开关切换。
 */
export function notifyVariableTrailingToggled(_enabled: boolean, symbol?: string): void {
    const now = Date.now();
    const symKey = normalizeSymbolKey(symbol);

    if (symKey) {
        const prev = symbolTrailingLastToggledAt.get(symKey) || 0;
        symbolTrailingLastToggledAt.set(symKey, Math.max(now, prev + 1));
    } else {
        globalTrailingLastToggledAt = Math.max(now, globalTrailingLastToggledAt + 1);
    }
}

/**
 * 当功能处于关闭 (OFF) 状态时，重置并清空持仓上的阶梯变量平仓历史最高盈利与激活状态，
 * 严禁在关闭期间记录或保留历史触发状态。
 */
export function resetVariableTrailingState(position: Position): void {
    if (!position) return;
    position.variableTrailingWasEnabled = false;
    position.variableTrailingActivated = false;
    position.variableTrailingMaxPnl = undefined;
    position.variableTrailingEnabledAt = undefined;
    position.variableTrailingActivatedAt = undefined;
    position.variableTrailingEntryPrice = undefined;
}

/**
 * 常规止盈 (Conventional)
 * 逻辑：当收益率超过 profitPercent 后，开始监控回撤。
 * 如果从最高点回撤超过 callbackPercent，则触发平仓。
 */
export function checkConventionalProfit(
    position: Position, 
    settings: ConventionalSettings, 
    close: (symbol: string, side: PositionSide, reason: string, ratio: number) => void
): boolean {
    if (!settings) return false;

    const currentPnl = position.unrealizedPnLPercentage || 0;
    // 实时更新并维持持仓的全局历史最高收益率（供常规固定止盈及面板展示使用）
    const recordedMax = position.maxPnLPercent || 0;
    const maxPnl = Math.max(recordedMax, currentPnl);
    if (maxPnl > recordedMax) {
        position.maxPnLPercent = maxPnl;
    }
    const positionValue = (position.amount || 0) * (position.entryPrice || 0);

    // 1. 阶梯式变量托底平仓检查 (Trailing floor profit protection - 最高优先级)
    const isTrailingActive = settings.trailingEnabled === true || String(settings.trailingEnabled) === 'true';
    if (!isTrailingActive) {
        // 功能关闭期间：严禁更新或保留阶梯式变量平仓的最高盈利与激活状态
        resetVariableTrailingState(position);
    } else {
        // 1.1 变量托底激活起征点解析（防止空字符串/null 被 Number() 转为 0 导致起征点骤降）
        const rawTriggerInput = settings.trailingTriggerProfit;
        const parsedTrigger =
            rawTriggerInput !== undefined &&
            rawTriggerInput !== null &&
            String(rawTriggerInput).trim() !== ''
                ? Number(rawTriggerInput)
                : NaN;
        const triggerThreshold = Number.isFinite(parsedTrigger) && parsedTrigger > 0 ? parsedTrigger : 1;

        const DEFAULT_VARIABLE_TIERS = [
            { minProfit: triggerThreshold, maxProfit: 10, retentionPercent: 30 },
            { minProfit: 10, maxProfit: 30, retentionPercent: 33 },
            { minProfit: 30, maxProfit: 50, retentionPercent: 35 },
            { minProfit: 50, maxProfit: 70, retentionPercent: 40 },
            { minProfit: 70, maxProfit: 100, retentionPercent: 45 },
            { minProfit: 100, maxProfit: 150, retentionPercent: 50 },
            { minProfit: 150, maxProfit: 250, retentionPercent: 55 },
            { minProfit: 250, maxProfit: 400, retentionPercent: 60 },
            { minProfit: 400, maxProfit: 600, retentionPercent: 65 },
            { minProfit: 600, maxProfit: 900, retentionPercent: 70 },
            { minProfit: 900, maxProfit: 3000, retentionPercent: 75 }
        ];

        const rawTiers = Array.isArray(settings.variableTrailingTiers) && settings.variableTrailingTiers.length > 0
            ? settings.variableTrailingTiers
            : DEFAULT_VARIABLE_TIERS;

        const validTiers = rawTiers
            .filter(t => t && !isNaN(Number(t.minProfit)) && !isNaN(Number(t.retentionPercent)))
            .map(t => ({
                minProfit: Number(t.minProfit),
                maxProfit: !isNaN(Number(t.maxProfit)) && Number(t.maxProfit) > 0 ? Number(t.maxProfit) : Infinity,
                retentionPercent: Number(t.retentionPercent)
            }))
            .sort((a, b) => a.minProfit - b.minProfit);

        // 最低有效盈利起点：必须同时满足激活起征点与第一阶梯起始盈利，且严格大于 0（亏损态绝不可激活）
        const lowestTierMin = validTiers.length > 0 ? validTiers[0].minProfit : triggerThreshold;
        const effectiveStartThreshold = Math.max(0.0001, triggerThreshold, lowestTierMin);

        const findMatchedTier = (pnlVal: number) => {
            if (pnlVal <= 0 || pnlVal < effectiveStartThreshold) return undefined;
            let tier = validTiers.find(t => pnlVal >= t.minProfit && pnlVal < t.maxProfit);
            if (!tier && validTiers.length > 0) {
                const highestTier = validTiers[validTiers.length - 1];
                if (pnlVal >= highestTier.minProfit) {
                    tier = highestTier;
                }
            }
            return tier;
        };

        const now = Date.now();
        const currentEntryPrice = Number(position.entryPrice || 0);
        const lastRelevantToggleAt = getLastRelevantToggleAt(position.symbol);
        const enabledAt = position.variableTrailingEnabledAt || 0;

        // 判断是否为“由关转开 (OFF -> ON)”或新持仓/加仓补仓后首次进入开启态：
        // 1. position.variableTrailingWasEnabled !== true（此前处于关闭状态或尚未在开启态初始化）
        // 2. enabledAt <= 0 或界面发生了新的开关切换 (lastRelevantToggleAt > enabledAt)
        // 3. 持仓均价因补仓/加仓发生变动
        const isTransitionFromOffToOn =
            position.variableTrailingWasEnabled !== true ||
            enabledAt <= 0 ||
            (lastRelevantToggleAt > 0 && lastRelevantToggleAt > enabledAt) ||
            (typeof position.variableTrailingEntryPrice === 'number' &&
                position.variableTrailingEntryPrice > 0 &&
                currentEntryPrice > 0 &&
                Math.abs(position.variableTrailingEntryPrice - currentEntryPrice) / position.variableTrailingEntryPrice > 1e-6);

        if (isTransitionFromOffToOn) {
            // 🔒【状态切换场景：从关闭 OFF 切换为开启 ON】
            // 1. 禁止继承历史状态：忽略关闭期间产生的 position.maxPnLPercent 及任何历史触发记录
            // 2. 校验当前实时盈亏范围：立即检查 currentPnl 是否达到最低有效盈利起点并落入有效阶梯
            const initialMatchedTier = findMatchedTier(currentPnl);
            const isCurrentlyInActiveRange =
                currentPnl > 0 &&
                currentPnl >= effectiveStartThreshold &&
                initialMatchedTier !== undefined;

            const effectiveEnabledAt = Math.max(now, lastRelevantToggleAt);
            position.variableTrailingWasEnabled = true;
            position.variableTrailingEnabledAt = effectiveEnabledAt;
            position.variableTrailingEntryPrice = currentEntryPrice;
            position.variableTrailingMaxPnl = currentPnl;
            position.variableTrailingActivated = isCurrentlyInActiveRange;
            position.variableTrailingActivatedAt = isCurrentlyInActiveRange ? effectiveEnabledAt : undefined;

            // 切换瞬间仅以实时数据作为新起点建立监控基准（若不在盈利范围内则保持未激活状态），严禁在切换当拍误触发平仓
            return false;
        }

        // 🟢【正常运行场景：持续开启 (variableTrailingWasEnabled === true)】
        // 仅在功能持续开启期间追踪并更新专属最高盈利
        const prevTrailingMax =
            typeof position.variableTrailingMaxPnl === 'number' && !isNaN(position.variableTrailingMaxPnl)
                ? position.variableTrailingMaxPnl
                : currentPnl;
        if (currentPnl > prevTrailingMax) {
            position.variableTrailingMaxPnl = currentPnl;
        } else {
            position.variableTrailingMaxPnl = prevTrailingMax;
        }

        // 若开启时处于亏损或未达起征点（未激活），在持续开启后实时盈亏首次达到最低盈利起点时正式激活
        if (!position.variableTrailingActivated) {
            const currentTier = findMatchedTier(currentPnl);
            if (currentPnl > 0 && currentPnl >= effectiveStartThreshold && currentTier !== undefined) {
                position.variableTrailingActivated = true;
                position.variableTrailingActivatedAt = Math.max(now, position.variableTrailingEnabledAt || now);
                position.variableTrailingMaxPnl = currentPnl;
            } else {
                // 实时盈亏仍未达到最低盈利起点：功能保持未激活状态，严禁触发平仓
                return false;
            }
        }

        // 🔒【执行平仓判断前的前置校验】：
        // 严格确认激活状态是在功能开启后产生的 (activated === true 且 activatedAt >= enabledAt)，且开启后专属最高盈利达到有效起征点
        const finalEnabledAt = position.variableTrailingEnabledAt || 0;
        const finalActivatedAt = position.variableTrailingActivatedAt || 0;
        const activePeakPnl =
            typeof position.variableTrailingMaxPnl === 'number' && !isNaN(position.variableTrailingMaxPnl)
                ? position.variableTrailingMaxPnl
                : 0;

        const isActivationValidAfterEnable =
            position.variableTrailingWasEnabled === true &&
            position.variableTrailingActivated === true &&
            finalEnabledAt > 0 &&
            finalActivatedAt >= finalEnabledAt &&
            (lastRelevantToggleAt === 0 || finalEnabledAt >= lastRelevantToggleAt) &&
            activePeakPnl > 0 &&
            activePeakPnl >= effectiveStartThreshold;

        if (!isActivationValidAfterEnable) {
            return false;
        }

        const matchedTier = findMatchedTier(activePeakPnl);

        if (matchedTier) {
            // 动态托底线 = 开启后最高盈利 * 保底留存百分比
            const dynamicFloor = (activePeakPnl * matchedTier.retentionPercent) / 100;
            // 🚀【纯动态留存托底】：只要从开启并激活后的最高浮盈冲高回撤跌破动态托底线 (currentPnl <= dynamicFloor)，立即平仓锁定留存利润
            const isDynamicFloorMet = currentPnl <= dynamicFloor;

            if (isDynamicFloorMet) {
                const closeRatio = settings.closePercent || 100;
                close(
                    position.symbol, 
                    position.side, 
                    `变量阶梯托底平仓触发(纯动态留存托底): 最高盈利 ${activePeakPnl.toFixed(2)}% (匹配区间 [${matchedTier.minProfit}%~${matchedTier.maxProfit === Infinity ? '∞' : matchedTier.maxProfit}%] 留存 ${matchedTier.retentionPercent}%, 动态线 ${dynamicFloor.toFixed(2)}%), 当前收益 ${currentPnl.toFixed(2)}% 已触及托底线`,
                    closeRatio
                );
                // 若为部分平仓 (<100%)，重置开启后峰值基准以防无限循环触发
                if (closeRatio < 100) {
                    const postCloseTier = findMatchedTier(currentPnl);
                    const stillActive = currentPnl > 0 && currentPnl >= effectiveStartThreshold && postCloseTier !== undefined;
                    const resetTs = Math.max(Date.now(), finalEnabledAt);
                    position.variableTrailingMaxPnl = currentPnl;
                    position.variableTrailingActivated = stillActive;
                    position.variableTrailingActivatedAt = stillActive ? resetTs : undefined;
                } else {
                    resetVariableTrailingState(position);
                }
                return true;
            }

            // 变量托底已激活接管，防止普通回撤规则提前抢平
            return false;
        }

        return false;
    }

    // 0. 门槛检查：持仓金额 (仅对常规固定百分比止盈生效)
    const minPos = Math.max(0, settings.minPosition || 0);
    if (minPos > 0 && positionValue < minPos) return false;

    // 2. 门槛检查：是否达到激活常规止盈的最低收益率
    if (settings.profitPercent !== undefined && settings.profitPercent > 0) {
        if (maxPnl < settings.profitPercent) return false;

        // 3. 回撤与硬保底双重门槛检查 (方案 A)
        const drawdown = maxPnl - currentPnl;
        const effectiveCallback = (settings.closePercent && settings.closePercent < 100 && settings.callbackPercent === 0) ? 0.01 : (settings.callbackPercent || 1);
        const targetThreshold = settings.profitPercent;

        // 🔒【方案 A 双重门槛】：
        // 条件 1: 必须发生真实完整的设定回调 (drawdown >= effectiveCallback)
        // 条件 2: 发生回调后的剩余盈利，必须保持 >= 基础激活门槛 targetThreshold
        const isDrawdownMet = drawdown >= effectiveCallback;
        const isProfitFloorMet = currentPnl >= targetThreshold || (maxPnl - effectiveCallback >= targetThreshold && drawdown >= effectiveCallback);

        if (isDrawdownMet && isProfitFloorMet) {
            close(
                position.symbol, 
                position.side, 
                `常规止盈触发(方案A双门槛): 收益 ${currentPnl.toFixed(2)}% (最高 ${maxPnl.toFixed(2)}%, 目标门槛 ${targetThreshold}%, 回调 ${drawdown.toFixed(2)}% >= ${effectiveCallback}%, 满足硬保底)`,
                settings.closePercent || 100
            );
            return true;
        }
    }

    return false;
}
