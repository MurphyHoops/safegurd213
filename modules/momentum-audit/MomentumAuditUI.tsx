
import React, { useEffect, useRef } from 'react';
import { useMomentumAudit } from './useMomentumAudit';
import { ScannerItem, List4Config, List3Config, ActionConfig } from '../../components/Scanner/scannerTypes';
import { PositionSide, Position } from '../../types';
import { normalizeSymbol } from '../../services/symbolUtils';
import { priceRegistry } from '../../services/priceRegistry';
import { eventBus } from '../../core/EventBus';
import List4_Momentum from './components/List4_Momentum';

interface Props {
    candidates: ScannerItem[]; // From List 3
    setChartData: (data: any) => void;
    executeTradeSafe: (symbol: string, side: PositionSide, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
    list3Config: List3Config; 
    realPrices: Record<string, number>;
    activePositions: Position[];
    onRemoveSignal?: (uniqueId: string) => void;
    actionConfig?: ActionConfig | null;
    onLog?: (type: any, message: string) => void;
    strategyId?: string;
    isBackground?: boolean;
    isActive?: boolean;
    onList4Snapshot?: (items: ScannerItem[], config: List4Config) => void;
}

const DEFAULT_CONFIG: List4Config = { 
    autoExecute: false, 
    midlineThreshold: 80, 
    breakoutThreshold: 10, // 进攻突破线默认10%
    maxBreakoutDeviation: 100, // 突破偏离上限默认 100% (以信号K线振幅为基准)
    directionFilter: 'BOTH', 
    enableThresholds: true, 
    enableAntiChase: false, 
    enable1440Fuse: false,
    enableAdvancedFilter: false,
    enableRev3K: false,
    rev3KCandles: 3,
    enableThrust: false,
    thrustThreshold: 1.0,
    invalidRetentionMinutes: 10, 
    removeInvalidMinutes: 15,
    removeTriggeredMinutes: 15,
    removeFuseMinutes: 15,
    removeInvalidCandles: 0,
    removeTradedCandles: 0,
    dormantRetentionCandles: 20,
    antiChaseConfig: { 
        longThresholds: { "2160": 0, "720": 0, "168": 0, "24": 0, "1": 0 },
        shortThresholds: { "2160": 0, "720": 0, "168": 0, "24": 0, "1": 0 },
    },
    enableAutoDirGuard: false,
    autoDirConfig: {
        limit1Q: 0,
        limit1M: 0,
        limit1W: 0,
        limit1D: 0,
        limit1H: 0
    }
};

const EXECUTION_LOCKS_STORAGE_KEY = 'SCANNER_LIST4_EXECUTION_LOCKS';
const LIST4_STORAGE_KEY = 'SCANNER_LIST4_RESULTS';
const LOCK_TTL_MS = 24 * 60 * 60 * 1000; // 24小时持久化锁

interface ExecutionLockRecord {
  status: 'SUCCESS' | number;
  timestamp: number;
  confirmedInPositions?: boolean;
}

// 1. 从 localStorage 恢复 24 小时内的信号开仓锁
const getInitialExecutionLocks = (): Map<string, ExecutionLockRecord> => {
  try {
    const raw = localStorage.getItem(EXECUTION_LOCKS_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw);
    const now = Date.now();
    const validEntries = Object.entries(parsed).filter(
      ([_, val]: [string, any]) =>
        val && typeof val === 'object' && val.timestamp && (now - val.timestamp < LOCK_TTL_MS)
    );
    return new Map(validEntries as [string, ExecutionLockRecord][]);
  } catch {
    return new Map();
  }
};

// 2. 写入持久化执行锁
export const saveExecutionLocks = (map: Map<string, ExecutionLockRecord>) => {
  try {
    const obj: Record<string, ExecutionLockRecord> = {};
    const now = Date.now();
    map.forEach((val, key) => {
      if (val && typeof val === 'object' && val.timestamp && (now - val.timestamp < LOCK_TTL_MS)) {
        obj[key] = val;
      }
    });
    localStorage.setItem(EXECUTION_LOCKS_STORAGE_KEY, JSON.stringify(obj));
  } catch (_) {}
};

// 3. 源头销毁：将SCANNER_LIST4_RESULTS中的对应币种彻底标记为 CONSUMED（已消费），防止重启后再读出 TRIGGERED
export const markList4SignalConsumedInStorage = (symbol: string, normalizeFn: (s: string) => string) => {
  try {
    const targetSym = normalizeFn(symbol);
    const raw = localStorage.getItem(LIST4_STORAGE_KEY);
    if (!raw) return;
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;

    let modified = false;
    const updatedList = list.map((item: any) => {
      if (item && normalizeFn(item.symbol || '') === targetSym) {
        modified = true;
        return {
          ...item,
          _consumed: true,
          consumedAt: Date.now(),
          momentum: {
            ...(item.momentum || {}),
            status: 'CONSUMED',
          },
        };
      }
      return item;
    });

    if (modified) {
      localStorage.setItem(LIST4_STORAGE_KEY, JSON.stringify(updatedList));
    }
  } catch (_) {}
};

// 4. 提取固定锚定时间戳（彻底解决跨 K 线重启导致 uniqueId 漂移的漏洞）
const getAnchoredCandleTimeSec = (item: any): number => {
  // 优先读取已经固化在 item 上的锚定时间戳
  if (typeof item._anchoredTimeSec === 'number' && item._anchoredTimeSec > 0) {
    return item._anchoredTimeSec;
  }

  const rawTime =
    item.structure?.signalTimeSec ||
    item.structure?.signalTime ||
    item.candleTimeSec ||
    item.timeSec ||
    (item.candle ? item.candle.time : 0);

  let validSec = 0;
  if (typeof rawTime === 'number' && !isNaN(rawTime) && rawTime > 0) {
    validSec = rawTime > 1e11 ? Math.floor(rawTime / 1000) : Math.floor(rawTime);
  } else if (typeof rawTime === 'string' && rawTime.trim() !== '') {
    const parsedTime = Date.parse(rawTime);
    if (!isNaN(parsedTime) && parsedTime > 0) {
      validSec = Math.floor(parsedTime / 1000);
    }
  }

  if (validSec <= 0) {
    const tf = item.tf || '15m';
    const match = tf.match(/(\d+)([mhd])/i);
    let intervalMs = 15 * 60 * 1000;
    if (match) {
      const num = parseInt(match[1], 10);
      const unit = match[2].toLowerCase();
      if (unit === 'm') intervalMs = num * 60 * 1000;
      else if (unit === 'h') intervalMs = num * 60 * 60 * 1000;
      else if (unit === 'd') intervalMs = num * 24 * 60 * 60 * 1000;
    }
    validSec = Math.floor(Math.floor(Date.now() / intervalMs) * intervalMs / 1000);

    // 关键【兜底时间戳持久化】：同步将该字段写回 localStorage['SCANNER_LIST4_RESULTS'] 对应标的中，防止跨 K 线刷新页面漂移
    try {
      const normTarget = normalizeSymbol(item.symbol || '');
      const keys = [LIST4_STORAGE_KEY];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(LIST4_STORAGE_KEY) && !keys.includes(k)) {
          keys.push(k);
        }
      }
      keys.forEach((key) => {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const list = JSON.parse(raw);
        if (!Array.isArray(list)) return;
        let modified = false;
        const updated = list.map((listItem: any) => {
          if (listItem && normalizeSymbol(listItem.symbol || '') === normTarget && listItem.tf === item.tf && listItem.direction === item.direction) {
            if (listItem._anchoredTimeSec !== validSec) {
              modified = true;
              return { ...listItem, _anchoredTimeSec: validSec };
            }
          }
          return listItem;
        });
        if (modified) {
          localStorage.setItem(key, JSON.stringify(updated));
        }
      });
    } catch (_) {}
  }

  // 关键：将计算出的时间戳反写固化到对象上，防止后续轮询漂移
  item._anchoredTimeSec = validSec;
  return validSec;
};

export const MomentumAuditModule: React.FC<Props> = ({ candidates, setChartData, executeTradeSafe, list3Config, realPrices, activePositions, onRemoveSignal, actionConfig, onLog, strategyId, isBackground = false, isActive = true, onList4Snapshot }) => {
    
    // PASS list3Config TO HOOK
    const { config, setConfig, list4, removeSymbol, clearItems } = useMomentumAudit(candidates, DEFAULT_CONFIG, list3Config, realPrices, activePositions, onRemoveSignal, strategyId);
    
    // Track executed signals to prevent duplicate orders for the same signal event
    // Map stores signalId -> { status: 'SUCCESS' | number, timestamp: number, confirmedInPositions?: boolean }
    const executionStatusRef = useRef<Map<string, ExecutionLockRecord>>(getInitialExecutionLocks());
    // 🔒 [单币多周期防并发锁] 杜绝同一币种在 15m、30m、1h 等多个周期同时突破时连续开仓 (120秒在途硬锁)
    const symbolLastExecutedRef = useRef<Map<string, number>>(new Map());
    // 启动保护：程序挂载前 2.5 秒内禁止自动下单，等待持仓与本地状态完全对齐
    const mountTimeRef = useRef<number>(Date.now());
    const list4Ref = useRef(list4);
    const activePositionsRef = useRef(activePositions);
    const executeTradeSafeRef = useRef(executeTradeSafe);
    const onLogRef = useRef(onLog);
    const configRef = useRef(config);
    const realPricesRef = useRef(realPrices);
    const actionConfigRef = useRef(actionConfig);
    const isActiveRef = useRef(isActive);
    const onList4SnapshotRef = useRef(onList4Snapshot);
    const strategyIdRef = useRef(strategyId || 'strat-1');

    // Render-phase synchronous ref updates eliminate race conditions with high-frequency WS ticks
    list4Ref.current = list4;
    activePositionsRef.current = activePositions;
    executeTradeSafeRef.current = executeTradeSafe;
    onLogRef.current = onLog;
    configRef.current = config;
    realPricesRef.current = realPrices;
    actionConfigRef.current = actionConfig;
    isActiveRef.current = isActive;
    onList4SnapshotRef.current = onList4Snapshot;
    strategyIdRef.current = strategyId || 'strat-1';

    // 🔒 [异步拒单回滚] 若底层 handleOpenPosition 异步返回 false，立即释放该标的 120s 在途锁并将 24h SUCCESS 锁回退为 10s 重试冷却
    useEffect(() => {
        const unsub = eventBus.subscribe('TRADE_OPEN_ASYNC_REJECTED', (payload: any) => {
            if (!payload || !payload.symbol) return;
            const payloadStrat = payload.strategyId || 'strat-1';
            if (payloadStrat !== strategyIdRef.current) return;
            const cleanSym = normalizeSymbol(payload.symbol);
            symbolLastExecutedRef.current.delete(cleanSym);
            const nowTs = Date.now();
            let modified = false;
            executionStatusRef.current.forEach((rec, key) => {
                if (key.startsWith(`${cleanSym}-`) && rec.status === 'SUCCESS' && !rec.confirmedInPositions) {
                    executionStatusRef.current.set(key, { status: nowTs, timestamp: nowTs });
                    modified = true;
                }
            });
            if (modified) {
                saveExecutionLocks(executionStatusRef.current);
            }
        });
        return () => unsub();
    }, []);

    // 🔒 [列表4核心驱动] 极速判定并执行开仓逻辑
    const checkAndExecuteList4Trades = useRef(() => {
        // 策略停用时绝不触发自动开仓
        if (isActiveRef.current === false) {
            return;
        }

        // 阻断刚重启瞬间 positions 尚未同步完成时的首屏竞态开仓
        if (Date.now() - mountTimeRef.current < 2500) {
            return;
        }

        const curConfig = configRef.current;
        const curActionConfig = actionConfigRef.current;
        const isMasterAutoOn = curActionConfig ? curActionConfig.autoExecute !== false : true;

        // 仅受列表4自身自动执行开关与主控开关控制（与列表3开关完全独立）
        if (curConfig.autoExecute !== true || !isMasterAutoOn) {
            return;
        }

        const now = Date.now();
        const currentList4 = list4Ref.current;
        const currentPositions = activePositionsRef.current;

        currentList4.forEach(item => {
            const cleanSym = normalizeSymbol(item.symbol || '');
            const st = item.momentum?.status;

            // 拦截已打上消费钢印的信号
            if ((item as any)._consumed || st === 'CONSUMED') {
                return;
            }

            if (st !== 'TRIGGERED') {
                return;
            }

            const candleTimeSec = getAnchoredCandleTimeSec(item);
            const uniqueId = `${cleanSym}-${item.tf}-${item.direction}-${candleTimeSec}`;
            
            // 方向过滤校验
            if (curConfig.directionFilter && curConfig.directionFilter !== 'BOTH') {
                if (curConfig.directionFilter === 'LONG' && item.direction !== 'LONG') {
                    return;
                }
                if (curConfig.directionFilter === 'SHORT' && item.direction !== 'SHORT') {
                    return;
                }
            }

            // 熔断拦截排队中标的直接跳过
            if (item.fuseBlocked) {
                if (!executionStatusRef.current.has(uniqueId + '-fused')) {
                    console.warn(`[List4 Auto] ${cleanSym} (${item.tf}) 突破确认! 但被熔断拦截: ${item.fuseReason}`);
                    executionStatusRef.current.set(uniqueId + '-fused', { status: 'SUCCESS', timestamp: now, confirmedInPositions: true });
                }
                return;
            }

            const rawLive = priceRegistry.getPrice(cleanSym) || realPricesRef.current[cleanSym] || item.price;
            const livePrice = (typeof rawLive === 'number' && rawLive > 0) ? rawLive : item.price;

            // 🔒 【核心锁 1：进攻突破线核验】(仅当开启阈值限制 enableThresholds === true 时强制校验突破线)
            const entryTrigger = item.momentum?.entryTrigger || 0;
            const triggerEpsilon = (livePrice || 1) * 0.00001;
            const maxDevPct = (typeof curConfig.maxBreakoutDeviation === 'number' && !isNaN(curConfig.maxBreakoutDeviation))
                ? curConfig.maxBreakoutDeviation
                : 100;

            const rawRange = typeof item.structure?.signalHeight === 'number' && item.structure.signalHeight > 0
                ? item.structure.signalHeight
                : ((typeof item.structure?.signalHigh === 'number' && typeof item.structure?.signalLow === 'number' && item.structure.signalHigh > item.structure.signalLow)
                    ? (item.structure.signalHigh - item.structure.signalLow)
                    : (entryTrigger * 0.01));
            const price_range = rawRange > (livePrice * 0.0005) ? rawRange : (livePrice * 0.0005);

            if (entryTrigger > 0 && curConfig.enableThresholds === true) {
                if (item.direction === 'LONG') {
                    const isBreakoutReached = livePrice >= (entryTrigger - triggerEpsilon);
                    const maxAllowedPrice = entryTrigger + (price_range * (maxDevPct / 100));
                    const isOverDeviated = livePrice > maxAllowedPrice;
                    // 🎯 开启阈值限制时同步检验进攻突破线与突破偏离上限
                    if (!isBreakoutReached || isOverDeviated) {
                        if (isOverDeviated) {
                            console.warn(`[List4 Auto] ❌ ${cleanSym} 突破偏离过大拦截: 现价 ${livePrice} 超出上限 ${maxAllowedPrice.toFixed(6)} (+${maxDevPct}% 振幅)`);
                        }
                        return;
                    }
                } else {
                    const isBreakoutReached = livePrice <= (entryTrigger + triggerEpsilon);
                    const minAllowedPrice = entryTrigger - (price_range * (maxDevPct / 100));
                    const isOverDeviated = livePrice < minAllowedPrice;
                    if (!isBreakoutReached || isOverDeviated) {
                        if (isOverDeviated) {
                            console.warn(`[List4 Auto] ❌ ${cleanSym} 突破偏离过大拦截: 现价 ${livePrice} 低于下限 ${minAllowedPrice.toFixed(6)} (-${maxDevPct}% 振幅)`);
                        }
                        return;
                    }
                }
            }

            // 🔒 【核心锁 2：前 NK 突破 - 仅在开启前NK突破开关时生效】
            const kCount = Math.max(1, Math.min(50, curConfig.rev3KCandles ?? 3));
            if (curConfig.enableRev3K === true) {
                if (!item.structure) {
                    return;
                }
                let maxClose: number | undefined = undefined;
                let minClose: number | undefined = undefined;
                if (item.structure.recentCloses && item.structure.recentCloses.length > 0) {
                    const priorCloses = item.structure.recentCloses.length > 1
                        ? item.structure.recentCloses.slice(0, -1)
                        : item.structure.recentCloses;
                    const slice = priorCloses.slice(-kCount);
                    if (slice.length > 0) {
                        maxClose = Math.max(...slice);
                        minClose = Math.min(...slice);
                    }
                }
                if (typeof maxClose !== 'number') maxClose = item.structure.maxClose3;
                if (typeof minClose !== 'number') minClose = item.structure.minClose3;

                if (item.direction === 'LONG') {
                    if (typeof maxClose !== 'number' || livePrice <= maxClose) {
                        return; // 缺少该周期真实K线极值或实时价格未越过前 NK 最高收盘价，绝对禁止开仓
                    }
                }
                if (item.direction === 'SHORT') {
                    if (typeof minClose !== 'number' || livePrice >= minClose) {
                        return; // 缺少该周期真实K线极值或实时价格未跌破前 NK 最低收盘价，绝对禁止开仓
                    }
                }
            }
            
            // 检查当前是否已有该币种持仓 (严格比对规范化 Symbol)
            const alreadyHasPosition = currentPositions.some(p => normalizeSymbol(p.symbol) === cleanSym && p.side === item.direction);
            const hasAnyPositionForSymbol = currentPositions.some(p => normalizeSymbol(p.symbol) === cleanSym);

            // 获取并更新该信号的执行锁状态
            const execRecord = executionStatusRef.current.get(uniqueId);

            // 若已成功开仓且持仓列表已确认，标记 confirmedInPositions
            if (alreadyHasPosition && execRecord && execRecord.status === 'SUCCESS') {
                execRecord.confirmedInPositions = true;
            }

            // 🛡️ 防误开锁机制：一旦该突破信号事件 (uniqueId) 成功执行开仓 (status === 'SUCCESS')，即使后续仓位被一键清仓或平仓，该信号事件的锁绝对保留，不重新开仓！
            if (!alreadyHasPosition && execRecord && execRecord.status === 'SUCCESS') {
                execRecord.confirmedInPositions = true;
                return; // 已经执行过开仓的信号事件，拦截任何重复开仓
            }

            // 检查执行状态与重试冷却
            const currentStatus = executionStatusRef.current.get(uniqueId);
            if (currentStatus && currentStatus.status === 'SUCCESS') {
                return;
            }
            if (currentStatus && typeof currentStatus.status === 'number' && now - currentStatus.status < 10000) {
                return; // 失败后 10 秒冷却
            }

            // 🔒 [单币跨周期/在途硬防重锁] 120秒内该标的是否已在途或已有持仓/开仓触发
            const lastExecutedTime = symbolLastExecutedRef.current.get(cleanSym) || 0;
            if (now - lastExecutedTime < 120000) {
                return; // 120秒内绝对拦截同标的重复开仓
            }

            if (!alreadyHasPosition && !hasAnyPositionForSymbol) {
                const tradeReason = `[列表4突破] [Auto] ${item.direction === 'LONG' ? '多' : '空'}${curConfig.enableThresholds === true ? '进攻突破' : '直通触发'}${curConfig.enableRev3K ? `+前${kCount}K确认` : ''} (${item.tf})`;
                console.log(`[List4 Auto] 🚀 突破条件达成！立即执行开仓 ${cleanSym} @ ${livePrice} 原因: ${tradeReason}`);
                
                // 立即对该标的打上 120 秒在途硬锁，阻断多周期 (5m/30m/1h) 并发穿透
                symbolLastExecutedRef.current.set(cleanSym, now);
                
                const signalCandle = item.structure ? {
                    high: item.structure.signalHigh,
                    low: item.structure.signalLow,
                    close: item.structure.signalPrice,
                    open: item.structure.signalPrice,
                    amplitude: (item.structure.signalHigh - item.structure.signalLow) / item.structure.signalLow
                } : undefined;

                const success = executeTradeSafeRef.current(
                    cleanSym, 
                    item.direction as PositionSide, 
                    livePrice, 
                    tradeReason, 
                    item.tf,
                    signalCandle
                );
                
                if (success) {
                    executionStatusRef.current.set(uniqueId, { status: 'SUCCESS', timestamp: now, confirmedInPositions: false });
                    saveExecutionLocks(executionStatusRef.current);
                    console.log(`[List4 Auto] ✅ ${cleanSym} 开仓指令已送达并成功执行 (已建立防重护卫锁)`);
                } else {
                    // 记录失败时间，进入 10 秒冷却后自动重试
                    symbolLastExecutedRef.current.delete(cleanSym);
                    executionStatusRef.current.set(uniqueId, { status: now, timestamp: now });
                    saveExecutionLocks(executionStatusRef.current);
                    console.warn(`[List4 Auto] ❌ ${cleanSym} 开仓执行受阻 (执行器拒绝)`);
                }
            }
        });
    });

    // 🔍 只读列表4快照同步（置于自动下单触发之前，确保配置变更后先同步快照再核验开仓）
    const lastList4SnapSigRef = useRef<string>('');
    useEffect(() => {
        if (isBackground || !onList4SnapshotRef.current) return;
        const listSig = (list4 || []).map(item =>
            `${item.symbol}_${item.tf}_${item.direction}_${item.momentum?.status || ''}_${item.fuseBlocked ? 1 : 0}_${item.fuseReason || ''}_${(item as any)._consumed ? 1 : 0}`
        ).join('|');
        const cfgSig = `${config?.autoExecute ? 1 : 0}_${config?.directionFilter || 'BOTH'}_${config?.enableThresholds ? 1 : 0}_${config?.enableAntiChase ? 1 : 0}_${config?.enable1440Fuse ? 1 : 0}_${config?.enableRev3K ? 1 : 0}_${config?.enableThrust ? 1 : 0}_${config?.enableAutoDirGuard ? 1 : 0}_${config?.maxBreakoutDeviation ?? 100}_${config?.breakoutThreshold ?? 10}_${config?.midlineThreshold ?? 80}`;
        const fullSig = `${cfgSig}::${listSig}`;
        if (fullSig !== lastList4SnapSigRef.current) {
            lastList4SnapSigRef.current = fullSig;
            onList4SnapshotRef.current(list4, config);
        }
    }, [isBackground, list4, config]);

    // --- 极速双保险驱动体系 ---
    // 1. WebSocket 价格直通监听 & 2. 500ms 兜底安全脉冲（仅在策略激活且列表4开启自动开仓时启用）
    useEffect(() => {
        if (!isActive || config.autoExecute !== true) {
            return;
        }

        const unsubscribe = priceRegistry.registerListener(() => {
            checkAndExecuteList4Trades.current();
        });
        const pulseTimer = setInterval(() => {
            checkAndExecuteList4Trades.current();
        }, 500);

        return () => {
            unsubscribe();
            clearInterval(pulseTimer);
        };
    }, [isActive, config.autoExecute]);

    // 3. 当 list4 列表刷新、持仓更新或开关变动时同步核验
    useEffect(() => {
        checkAndExecuteList4Trades.current();
    }, [list4, activePositions, config.autoExecute, config.directionFilter, config.enableThresholds, actionConfig?.autoExecute, isActive]);

    if (isBackground) {
        return null;
    }

    return (
        <List4_Momentum 
            config={config} 
            setConfig={setConfig} 
            list4={list4} 
            list3Config={list3Config} // Pass through for UI filtering
            executeTradeSafe={executeTradeSafe}
            setChartData={setChartData}
            onRemoveItem={removeSymbol}
            onClearItems={clearItems}
        />
    );
};
