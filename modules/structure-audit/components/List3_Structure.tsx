// 🔒 LOCKED_MODULE: LIST 3 [结构深度审计 视图展示组件]
// @LOCKED: 严格原子化单独锁定。未经用户明确的专属书面指令，严禁擅自修改、重构或变动任何功能与代码。

import React, { useMemo, useEffect, useRef, useState } from "react";
import {
  Loader2,
  Search,
  Activity,
  Eye,
  ShieldCheck,
  Maximize2,
  Trash2,
  History,
} from "lucide-react";
import {
  List3Config,
  ScannerItem,
  ActionConfig,
  COLUMN_WIDTH_CLASS,
  StructureScanStatus,
  List3SignalResult,
} from "../../../components/Scanner/scannerTypes";
import { PositionSide, Position } from "../../../types";
import { List3Control } from "./Control";
import { List3Item } from "./Item";
import { ScannerVisualizerModal } from "../../../components/ScannerVisualizerModal";
import { ScannerHistoryModal, useAutoHistoryLogger } from "../../momentum-audit/components/ScannerHistoryModal";
import { checkList3SignalPasses } from "../../../services/rules/list3_structure";
import { normalizeSymbol } from "../../../services/symbolUtils";
import { resolveTriggerSourcesFromItem, resolveTriggerSourcesFromList3Result } from "../../../services/triggerSourceUtils";

interface Props {
  config: List3Config;
  setConfig: React.Dispatch<React.SetStateAction<List3Config>>;
  countdowns: Record<string, string>;
  list3: ScannerItem[];
  setChartData: (data: any) => void;
  executeTradeSafe: (
    symbol: string,
    side: PositionSide,
    price: number,
    reason: string,
    signalTf?: string,
    signalCandle?: any,
    entryEmas?: any,
  ) => boolean;
  actionConfig: ActionConfig;
  scanningStatus: StructureScanStatus | null;
  activePositions: Position[];
  onRemoveItem: (symbol: string) => void;
  onClearItems: () => void;
}

const List3_Structure: React.FC<Props> = ({
  config,
  setConfig,
  countdowns,
  list3,
  setChartData,
  executeTradeSafe,
  actionConfig,
  scanningStatus,
  activePositions,
  onRemoveItem,
  onClearItems,
}) => {
  // Auto History Logger for List 3 (Structure Audit)
  const [showVisualizer, setShowVisualizer] = useState(false);
  const [showHistory, setShowHistory] = useState(false);

  // 🛡️ [方案 1: DOM 节点防爆与按需物理渲染上限 - 默认初始显示前 30 个信号卡片]
  const [visibleCount, setVisibleCount] = useState(30);

  // --- DYNAMIC FILTERING LOGIC ---
  const filteredList = useMemo(() => {
    if (!list3) return [];

    // 🔒 [STRICT DE-DUPLICATION]: 绝对保证列表3每个币种只保留唯一卡片，同币种同周期绝不重复显示
    const dedupedCoinsMap = new Map<string, ScannerItem>();

    list3.forEach((item) => {
      // Defensive Check: Ensure item and list3Results exist
      if (!item || !item.symbol || !item.list3Results) return;

      const validResults = item.list3Results.filter((r) =>
        checkList3SignalPasses(r, config, item.adjacentStrictTrends)
      );

      // Minimum Results Check
      if (validResults.length === 0) return;

      // 周期去重：确保同一个币种下同一个周期绝不重复存在
      const tfMap = new Map<string, List3SignalResult>();
      validResults.forEach((r) => {
        const sigKey = `${r.tf}_${r.direction || 'LONG'}`;
        const cur = tfMap.get(sigKey);
        if (!cur || (r.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
          tfMap.set(sigKey, r);
        }
      });
      const uniqueResults = Array.from(tfMap.values());
      if (uniqueResults.length === 0) return;

      const norm = normalizeSymbol(item.symbol);
      const existing = dedupedCoinsMap.get(norm);
      if (!existing) {
        dedupedCoinsMap.set(norm, { ...item, list3Results: uniqueResults });
      } else {
        // 合并重复币种卡片的信号，并再次去重周期
        const mergedMap = new Map<string, List3SignalResult>();
        (existing.list3Results || []).forEach((r) => {
          mergedMap.set(`${r.tf}_${r.direction || 'LONG'}`, r);
        });
        uniqueResults.forEach((r) => {
          const sigKey = `${r.tf}_${r.direction || 'LONG'}`;
          const cur = mergedMap.get(sigKey);
          if (!cur || (r.structure?.lag || 0) <= (cur.structure?.lag || 0)) {
            mergedMap.set(sigKey, r);
          }
        });
        existing.list3Results = Array.from(mergedMap.values());
      }
    });

    const resultList = Array.from(dedupedCoinsMap.values());
    if (config?.sortModeList3 === 'STARS') {
      resultList.sort((a, b) => {
        const getStars = (item: ScannerItem) => Math.max(0, ...(item.list3Results || []).map(r => {
          const st = r.structure;
          if (!st) return 0;
          let score = 0;
          if (st.isColorValid) score++;
          if (st.isStrictTrend) score++;
          if ((st as any).resonancePassed !== false) score++;
          if (st.isAdvancedFilterPassed !== false) score++;
          if (st.isPriorReverseFound) score++;
          return score;
        }));
        return getStars(b) - getStars(a);
      });
    }
    return resultList;
  }, [list3, config]);

  useAutoHistoryLogger('LIST3', filteredList || [], activePositions || []);

  // --- AUTO EXECUTE LOGIC ---
  const executedRef = useRef<Set<string>>(new Set());
  // 🔒 [单币多周期防并发锁] 杜绝同一币种在不同周期同时被触发开仓
  const symbolLastExecutedRef = useRef<Map<string, number>>(new Map());
  const activePositionsRef = useRef(activePositions);
  const executeTradeSafeRef = useRef(executeTradeSafe);

  useEffect(() => { activePositionsRef.current = activePositions; }, [activePositions]);
  useEffect(() => { executeTradeSafeRef.current = executeTradeSafe; }, [executeTradeSafe]);

  // 🔒 [CODE LOCK - UNIFIED PIPELINE DISCIPLINE]
  // Automatic trade execution is strictly governed by List 4 (Momentum Audit) double-lock breakout engine.
  // List 3 purely serves as the structural audit pipeline stage and does not prematurely fire market orders.
  useEffect(() => {
    // Pipeline passed; candidates flow cleanly into List 4 for Attack Breakout & N-Candle Breakout confirmation.
  }, [filteredList, config.autoSimOpen, actionConfig?.autoExecute]);

  // Active Rules for Display (IDLE State)
  const activeRules = useMemo(() => {
    if (!config) return "Loading...";
    const rules = [];
    if (config.strictTrend) rules.push("Strict Trend");
    if (config.enableMultiResonance)
      rules.push(`Resonance(min:${config.minResonanceCount})`);
    if (config.enableAmplitudeAudit) rules.push("Amplitude");
    if (config.checkCandleColor) rules.push("Color");
    return rules.length > 0 ? rules.join(" | ") : "Standard Audit";
  }, [config]);

  return (
    <div
      className={`flex flex-col h-full bg-slate-900 border-r border-slate-800 ${COLUMN_WIDTH_CLASS}`}
    >
      <List3Control
        config={config}
        setConfig={setConfig}
        countdowns={countdowns}
      />

      {/* PERSISTENT STATUS WINDOW */}
      <div className="mx-3 mt-2 mb-1 bg-indigo-900/10 border border-indigo-500/20 rounded p-2 relative overflow-hidden transition-all min-h-[52px] flex flex-col justify-center">
        {scanningStatus ? (
          <>
            <div className="absolute inset-0 bg-indigo-500/5 animate-pulse"></div>
            <div className="flex justify-between items-center mb-1 relative z-10">
              <span className="text-[10px] font-bold text-indigo-300 flex items-center gap-1">
                <Loader2 size={10} className="animate-spin" /> 深度审计中...
              </span>
              <span className="text-[10px] font-mono text-indigo-200">
                {Math.round(
                  (scanningStatus.current / (scanningStatus.total || 1)) * 100,
                )}
                %
              </span>
            </div>

            <div className="h-1 bg-indigo-900/50 rounded-full overflow-hidden mb-1.5 relative z-10">
              <div
                className="h-full bg-indigo-500 transition-all duration-300 ease-out"
                style={{
                  width: `${(scanningStatus.current / (scanningStatus.total || 1)) * 100}%`,
                }}
              />
            </div>

            <div className="flex flex-col gap-0.5 relative z-10">
              <div className="flex justify-between items-center text-[9px] text-slate-400">
                <span className="italic opacity-80">
                  {scanningStatus.currentAction || "Initializing..."}
                </span>
                <div className="flex gap-1 overflow-hidden max-w-[80px]">
                  {(scanningStatus.symbols || [])
                    .slice(scanningStatus.current, scanningStatus.current + 2)
                    .map((s, idx) => (
                      <span
                        key={`${s}-${idx}`}
                        className="font-mono text-white"
                      >
                        {s.replace("USDT", "")}
                      </span>
                    ))}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-col justify-center items-center h-full relative z-10 opacity-70">
            <div className="flex items-center gap-1.5 text-[10px] font-bold text-slate-400 mb-1">
              <Eye size={12} className="text-emerald-500" />
              <span>实时监控就绪 (Standby)</span>
            </div>
            <div className="text-[9px] text-indigo-400/80 flex items-center gap-1 bg-indigo-900/20 px-2 py-0.5 rounded border border-indigo-500/10">
              <ShieldCheck size={9} />
              Active: {activeRules}
            </div>
          </div>
        )}
      </div>

      <div className="px-3 py-2 bg-slate-950/50 border-b border-slate-800 flex justify-between items-center sticky top-0">
        <div className="flex items-center gap-2">
          <div className="text-[10px] font-bold text-slate-500 uppercase flex items-center gap-1">
            <Activity size={12} /> 3. 结构审计
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={() => setConfig(p => ({ ...p, sortModeList3: p.sortModeList3 === 'STARS' ? 'LATEST' : 'STARS' }))}
              className={`px-1.5 py-0.5 rounded border text-[9px] font-bold transition-all ${
                config?.sortModeList3 === 'STARS'
                  ? 'bg-amber-500/20 text-amber-300 border-amber-500/50 shadow-[0_0_6px_rgba(245,158,11,0.2)]'
                  : 'bg-slate-800 text-slate-400 border-slate-700'
              }`}
              title="切换排序模式: ⭐星级高低置顶 / 最新时间排序"
            >
              {config?.sortModeList3 === 'STARS' ? '⭐ 星级置顶' : '🕒 时间排序'}
            </button>
            <button
              onClick={(e) => {
                e.stopPropagation();
                onClearItems();
              }}
              className="flex items-center gap-1.5 px-2 py-1 bg-red-900/20 hover:bg-red-900/40 rounded border border-red-500/30 text-red-400 transition-all text-[10px] font-bold"
              title="清空审计列表"
            >
              <Trash2 size={11} />
              <span>清空</span>
            </button>
            <button
              onClick={() => setShowHistory(true)}
              className="flex items-center gap-1.5 px-2 py-1 bg-slate-800 hover:bg-emerald-900/50 rounded border border-emerald-500/30 text-emerald-500 transition-all text-[10px] font-bold"
              title="查看历史记录"
            >
              <History size={11} />
              <span>历史</span>
            </button>
            <button
              onClick={() => setShowVisualizer(true)}
              className="p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-indigo-400 transition-all border border-transparent hover:border-indigo-500/30"
              title="放大查看 K 线大图"
            >
              <Maximize2 size={11} />
            </button>
          </div>
        </div>
        <div className="text-xs font-mono font-bold text-white">
          {filteredList.length}
        </div>
      </div>

      {showVisualizer && (
        <ScannerVisualizerModal
          title="3. 爆发结构"
          items={filteredList.flatMap((i) => {
            const signals = i.list3Results || [];
            if (signals.length === 0) {
              return [{
                symbol: i.symbol,
                timeframe: i.tf || '15m',
                direction: i.direction,
                triggerSources: resolveTriggerSourcesFromItem(i, i.tf || '15m', i.direction),
                source: 'list3',
                isPreWait: false,
                showAuditLines: true
              }];
            }
            return signals.map(res => {
              const dir = res.direction || i.direction || 'LONG';
              const isLong = dir === 'LONG';
              const st = res.structure;
              const price = i.price || 0;
              const rawHigh = typeof st?.signalHigh === 'number' && st.signalHigh > 0 ? st.signalHigh : (st?.signalPrice ?? price);
              const rawLow = typeof st?.signalLow === 'number' && st.signalLow > 0 ? st.signalLow : (st?.signalPrice ?? price);
              const high = Math.max(rawHigh, rawLow);
              const low = Math.min(rawHigh, rawLow);
              const raw_price_range = high - low;
              const price_range = raw_price_range > (price * 0.0005) ? raw_price_range : (price * 0.0005);

              const triggerPrice = isLong ? (high + price_range * 0.1) : (low - price_range * 0.1);
              const defensePrice = isLong ? (high - price_range * 0.8) : (low + price_range * 0.8);

              return {
                symbol: i.symbol,
                timeframe: res.tf || i.tf || '15m',
                direction: dir,
                triggerSources: resolveTriggerSourcesFromList3Result(res, i),
                source: 'list3',
                isPreWait: false,
                showAuditLines: true,
                extraLines: [
                  { price: triggerPrice, label: `进攻突破线(${isLong ? '多' : '空'})`, color: '#38bdf8', style: 'dashed' },
                  { price: defensePrice, label: `中轴防守线(${isLong ? '多' : '空'})`, color: '#f59e0b', style: 'dashed' }
                ]
              };
            });
          })}
          defaultTf="15m"
          executeTradeSafe={executeTradeSafe}
          onClose={() => setShowVisualizer(false)}
        />
      )}
      {showHistory && (
        <ScannerHistoryModal listType="LIST3" setChartData={setChartData} onClose={() => setShowHistory(false)} />
      )}

      <div className="flex-1 overflow-y-auto p-2 space-y-2 custom-scrollbar bg-slate-950/20">
        {filteredList.length === 0 && !scanningStatus && (
          <div className="flex flex-col items-center justify-center h-24 opacity-30 text-slate-500">
            <Search size={24} className="mb-1" />
            <span className="text-[10px]">等待符合条件的信号...</span>
          </div>
        )}
        {filteredList.slice(0, visibleCount).map((item, idx) => (
          <List3Item
            key={`${item.symbol}-${idx}`}
            item={item}
            results={item.list3Results}
            setChartData={setChartData}
            executeTradeSafe={executeTradeSafe}
            onRemove={() => onRemoveItem(item.symbol)}
            idx={idx}
          />
        ))}

        {filteredList.length > visibleCount && (
          <div className="py-2 px-3 bg-slate-900/80 border border-slate-800 rounded-lg flex items-center justify-between text-xs text-slate-400 mt-1 shadow-inner">
            <span className="text-[10px]">已显示前 {visibleCount} 项 / 共 {filteredList.length} 项信号</span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setVisibleCount(prev => Math.min(prev + 30, filteredList.length))}
                className="px-2 py-0.5 bg-slate-800 hover:bg-slate-700 text-indigo-300 rounded border border-slate-700 text-[10px] font-bold transition-all cursor-pointer"
              >
                更多 (+30)
              </button>
              <button
                type="button"
                onClick={() => setVisibleCount(filteredList.length)}
                className="px-2 py-0.5 bg-indigo-600/30 hover:bg-indigo-600 text-indigo-200 hover:text-white rounded border border-indigo-500/40 text-[10px] font-bold transition-all cursor-pointer"
              >
                展开全部
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default List3_Structure;
