import React, { useState, useEffect, useMemo } from 'react';
import { AppSettings, Position, PositionSide, SimulationSettings, StopLossSettings, TradeLog } from '../types';
import { Target, Shield, AlertTriangle, RefreshCw, Settings, BookOpen, History } from 'lucide-react';
import { audioService } from '../services/audioService';

// --- ATOMIC MODULES ---
import { ProfitManagerModule } from '../modules/profit-manager';
import { HedgeGuardianModule } from '../modules/hedge-guardian';
import { RescueTacticsModule } from '../modules/rescue-tactics';
import { AutoPilotModule } from '../modules/auto-pilot';
import { SystemCoreModule } from '../modules/system-core';
import { UserGuideModule } from '../modules/user-guide';
import { BacktesterModule } from '../modules/backtester/BacktesterModule';
import { SystemMonitorModule } from '../modules/system-monitor/SystemMonitorUI';
import { Terminal, Radar } from 'lucide-react';
import { ErrorBoundary } from './ErrorBoundary';
import { ScoutUnifiedHub } from './ScoutUnifiedHub';
import { priceRegistry } from '../services/priceRegistry';
import {
    clearStaircaseBrowserCache,
    detectDirectionFromPositions,
} from '../services/staircaseHedge/strategyEngine';

import ModuleHeader from './Settings/ModuleHeader';
import { GlobalProcessGuard } from './Settings/GlobalProcessGuard';
import { StrategyRulesModal } from './Settings/StrategyRulesModal';

interface Props {
    settings: AppSettings;
    previewData: { symbol: string }[];
    handleChange: (section: keyof AppSettings, key: string, value: any) => void;
    onBatchOpen: (simSettings: SimulationSettings) => void;
    onFactoryReset: () => void;
    onOpenScanner: () => void;
    onToggleSim: () => void;
    isSimulating: boolean;
    systemStats: {
        balance: number;
        positionCount: number;
        tradeCount: number;
        logCount: number;
    };
    onOpenManual: () => void; 
    onRestoreSettings: (settings: AppSettings) => void;
    onOpenSaviorLab: (tab: 'DNA' | 'BACKTEST') => void;
    onUpdateBinanceRealBalance?: (balance: number, realPositions?: any[]) => void;
    onUpdateOkxRealBalance?: (equity: number, available: number, realPositions?: any[]) => void;
    activePositions?: Position[];
    activeTradeLogs?: TradeLog[];
    realPrices?: Record<string, number>;
}

const SettingsPanel: React.FC<Props> = React.memo(({ settings, handleChange, onFactoryReset, onOpenScanner, onToggleSim, isSimulating, onOpenManual, onRestoreSettings, onOpenSaviorLab, onUpdateBinanceRealBalance, onUpdateOkxRealBalance, activePositions, activeTradeLogs, realPrices }) => {
    
    const [expandedModule, setExpandedModule] = useState<number | null>(6); // Default to User Guide
    const [showStrategy43Info, setShowStrategy43Info] = useState(false);
    const [showScoutProPanel, setShowScoutProPanel] = useState(false);
    
    // --- System Guard State (Lifted Up) ---
    const [wakeLock, setWakeLock] = useState<any>(null);
    const [bgModeActive, setBgModeActive] = useState(false);

    // Auto-enable on mount
    useEffect(() => {
        let lock: any = null;
        let isMounted = true;
        let isRequesting = false;
        let handleInteraction: (() => Promise<void>) | null = null;

        const clearInteractionListeners = () => {
            if (handleInteraction) {
                document.removeEventListener('click', handleInteraction);
                document.removeEventListener('touchstart', handleInteraction);
                handleInteraction = null;
            }
        };

        const requestWakeLock = async () => {
            if (!isMounted || lock || isRequesting || !('wakeLock' in navigator)) return;
            isRequesting = true;
            try {
                lock = await (navigator as any).wakeLock.request('screen');
                if (isMounted) {
                    setWakeLock(lock);
                    lock.addEventListener('release', () => {
                        lock = null;
                        if (isMounted) setWakeLock(null);
                    });
                }
            } catch (err: any) {
                console.warn('Auto wake lock failed:', err.message);
                // If it failed due to NotAllowedError, we can try again on first user interaction
                if (err.name === 'NotAllowedError' && isMounted) {
                    clearInteractionListeners();
                    handleInteraction = async () => {
                        clearInteractionListeners();
                        await requestWakeLock();
                    };
                    document.addEventListener('click', handleInteraction);
                    document.addEventListener('touchstart', handleInteraction);
                }
            } finally {
                isRequesting = false;
            }
        };

        const enableGuards = async () => {
            // Enable background keep-alive
            if (!bgModeActive) {
                audioService.enableBackgroundMode();
                setBgModeActive(true);
            }
            
            // Enable screen wake lock
            await requestWakeLock();
        };
        
        enableGuards();
        
        return () => {
            isMounted = false;
            clearInteractionListeners();
            if (lock) {
                lock.release().catch(console.error);
            }
        };
    }, []);

    const toggleModule = (id: number) => {
        setExpandedModule(expandedModule === id ? null : id);
    };

    // Helper: Update Nested Setting (Passed to ProfitManager)
    const updateNested = (section: keyof AppSettings, subsection: string, key: string, value: any) => {
        const currentSection = settings[section] as any;
        const currentSub = currentSection[subsection] || {};
        handleChange(section, subsection, { ...currentSub, [key]: value });
    };
    
    // Helper: Toggle Exclusive Feature for Rescue Module (1 / 2 / 3 / 4 mutually exclusive)
    const toggleModule3Feature = (feature: keyof StopLossSettings) => {
        const current = settings.stopLoss;
        const willEnable = !current[feature];

        const willTurnOffStaircase =
            Boolean(current.staircaseAntiLiqEnabled) &&
            ((feature === 'staircaseAntiLiqEnabled' && !willEnable) ||
                (feature !== 'staircaseAntiLiqEnabled' && willEnable));

        if (willEnable) {
            if (feature === 'hedgeProfitClear') {
                handleChange('stopLoss', 'callbackProfitClear', false);
                handleChange('stopLoss', 'staircaseAntiLiqEnabled', false);
                handleChange('stopLoss', 'amputationEnabled', false);
            } else if (feature === 'callbackProfitClear') {
                handleChange('stopLoss', 'hedgeProfitClear', false);
                handleChange('stopLoss', 'staircaseAntiLiqEnabled', false);
                handleChange('stopLoss', 'amputationEnabled', false);
            } else if (feature === 'staircaseAntiLiqEnabled') {
                handleChange('stopLoss', 'hedgeProfitClear', false);
                handleChange('stopLoss', 'callbackProfitClear', false);
                handleChange('stopLoss', 'amputationEnabled', false);
                handleChange('stopLoss', 'fuseEnabled', false);
            } else if (feature === 'amputationEnabled') {
                handleChange('stopLoss', 'hedgeProfitClear', false);
                handleChange('stopLoss', 'callbackProfitClear', false);
                handleChange('stopLoss', 'staircaseAntiLiqEnabled', false);
            }
        }

        if (willTurnOffStaircase) {
            clearStaircaseBrowserCache();
            void fetch('/api/staircase/reset', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: '{}',
            }).catch(() => {});
        }
        
        handleChange('stopLoss', feature as string, willEnable);
    };

    const staircaseSlotSummary = useMemo(() => {
        if (!settings.stopLoss.staircaseAntiLiqEnabled) {
            return {
                hasLiveSlotTotal: false,
                slotTotalAmountU: 100,
                symbolSlotKey: '',
                coinCount: 0,
                detectedDirection: 'PENDING' as const,
            };
        }
        const valid = (activePositions || []).filter(
            (p) => p && Number(p.amount) > 0 && !p.isBeingClosed
        );
        const primary = valid.filter(
            (p) => !p.isHedge && !p.mainPositionId && !String(p.entryId || '').startsWith('HEDGE_')
        );
        const dirSource = primary.length > 0 ? primary : valid;

        const calcPosU = (p: Position): number => {
            const u =
                Number(p.cost_usdt) > 0
                    ? Number(p.cost_usdt)
                    : Number(p.initialAmountUsdt) > 0
                      ? Number(p.initialAmountUsdt)
                      : Number(p.margin) > 0
                        ? Number(p.margin)
                        : Number(p.amount) * Number(p.entryPrice || p.markPrice || 0);
            return Number.isFinite(u) && u > 0 ? u : 0;
        };

        const perSymbolSlotMap = new Map<string, number>();
        for (const p of primary) {
            const sym = String(p.symbol || '').trim().toUpperCase();
            if (!sym) continue;
            const u = calcPosU(p);
            if (u > 0) {
                perSymbolSlotMap.set(sym, Math.round(((perSymbolSlotMap.get(sym) || 0) + u) * 100) / 100);
            }
        }

        const coinEntries = Array.from(perSymbolSlotMap.entries()).sort(([a], [b]) => a.localeCompare(b));
        const totalPrimaryU = coinEntries.reduce((sum, [, u]) => sum + u, 0);
        const coinCount = coinEntries.length;
        const singleCoinSlotU =
            coinCount > 0 ? Math.round((totalPrimaryU / coinCount) * 100) / 100 : 100;
        const symbolSlotKey = coinEntries
            .slice(0, 50)
            .map(([sym, u]) => `${sym}:${u.toFixed(2)}`)
            .join(',');

        const longPos = dirSource.filter((p) => p.side === PositionSide.LONG);
        const shortPos = dirSource.filter((p) => p.side === PositionSide.SHORT);
        const longAmountU = longPos.reduce((sum, p) => sum + calcPosU(p), 0);
        const shortAmountU = shortPos.reduce((sum, p) => sum + calcPosU(p), 0);
        const detectedDirection = detectDirectionFromPositions({
            longCoins: longPos.map((p) => p.symbol),
            shortCoins: shortPos.map((p) => p.symbol),
            longAmountU,
            shortAmountU,
        });

        return {
            hasLiveSlotTotal: totalPrimaryU > 0 && coinCount > 0,
            slotTotalAmountU: singleCoinSlotU,
            symbolSlotKey,
            coinCount,
            detectedDirection,
        };
    }, [activePositions, settings.stopLoss.staircaseAntiLiqEnabled]);

    const staircaseSymbolsKey = useMemo(() => {
        if (!settings.stopLoss.staircaseAntiLiqEnabled) return '';
        return Array.from(
            new Set(
                (activePositions || [])
                    .filter((p) => p && Number(p.amount) > 0 && !p.isBeingClosed && p.symbol)
                    .map((p) => String(p.symbol).toUpperCase())
            )
        )
            .sort()
            .slice(0, 50)
            .join(',');
    }, [activePositions, settings.stopLoss.staircaseAntiLiqEnabled]);

    useEffect(() => {
        if (!settings.stopLoss.staircaseAntiLiqEnabled) {
            return;
        }
        const controller = new AbortController();
        const symbols = staircaseSymbolsKey ? staircaseSymbolsKey.split(',').filter(Boolean) : [];
        const symbolSlotAmountsU: Record<string, number> = {};
        if (staircaseSlotSummary.symbolSlotKey) {
            for (const entry of staircaseSlotSummary.symbolSlotKey.split(',')) {
                const [sym, valStr] = entry.split(':');
                const val = Number(valStr);
                if (sym && Number.isFinite(val) && val > 0) {
                    symbolSlotAmountsU[sym] = val;
                }
            }
        }

        void fetch('/api/staircase/sync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
                enabled: true,
                maxRounds: Math.max(1, Number(settings.stopLoss.staircaseMaxRounds ?? 3) || 3),
                slotTotalAmountU: staircaseSlotSummary.hasLiveSlotTotal ? staircaseSlotSummary.slotTotalAmountU : 0,
                symbolSlotAmountsU,
                activeExchange: settings.system?.activeExchange === 'OKX' ? 'OKX' : 'BINANCE',
                realTrading: Boolean(settings.system?.realTrading),
                symbols,
            }),
        }).catch(() => {});

        return () => {
            controller.abort();
        };
    }, [
        settings.stopLoss.staircaseAntiLiqEnabled,
        settings.stopLoss.staircaseMaxRounds,
        settings.system?.activeExchange,
        settings.system?.realTrading,
        staircaseSlotSummary.hasLiveSlotTotal,
        staircaseSlotSummary.slotTotalAmountU,
        staircaseSlotSummary.symbolSlotKey,
        staircaseSymbolsKey,
    ]);

    // --- GUARD FUNCTIONS ---
    const toggleWakeLock = async () => {
        if (wakeLock) {
            try {
                await wakeLock.release();
                setWakeLock(null);
                audioService.speak("屏幕常亮已关闭");
            } catch (e) {
                console.error(e);
            }
        } else {
            try {
                if ('wakeLock' in navigator) {
                    const lock = await (navigator as any).wakeLock.request('screen');
                    setWakeLock(lock);
                    audioService.speak("屏幕常亮已开启");
                    lock.addEventListener('release', () => {
                        setWakeLock(null);
                    });
                } else {
                    alert("您的浏览器暂不支持屏幕控制 API，请在手机系统设置中手动将自动锁屏设置为“从不”。");
                }
            } catch (err: any) {
                console.error(`${err.name}, ${err.message}`);
                audioService.speak("开启失败，请检查浏览器权限");
            }
        }
    };

    const toggleBgMode = () => {
        if (!bgModeActive) {
            audioService.enableBackgroundMode();
            setBgModeActive(true);
            audioService.speak("后台保活已激活");
        }
    };

    // --- BACKUP & RESTORE LOGIC (PC Client Persistent Upgrade Support) ---
    const handleExportSettings = (name: string) => {
        try {
            const localData: Record<string, string> = {};
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && (key.startsWith('SCANNER_') || key.startsWith('SAVIOR_') || key.startsWith('GRID_') || key.startsWith('MOMENTUM_') || key.startsWith('LIST') || key.startsWith('BACKTEST_'))) {
                    const val = localStorage.getItem(key);
                    if (val !== null) {
                        localData[key] = val;
                    }
                }
            }

            const backupPayload = {
                version: "2.0",
                timestamp: Date.now(),
                settings: settings,
                localStorageSnapshot: localData
            };

            const dataStr = JSON.stringify(backupPayload, null, 2);
            const blob = new Blob([dataStr], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            const sanitized = name ? name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]/g, '').trim() : '';
            const fileName = sanitized ? `${sanitized}_${new Date().toISOString().slice(0,10)}.json` : `savior_pc_backup_${new Date().toISOString().slice(0,10)}.json`;
            a.download = fileName;
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
            audioService.speak('全量配置与本地缓存已成功导出备份');
        } catch (err) {
            console.error('Export failed:', err);
            audioService.speak('导出备份失败', true);
        }
    };

    const handleFileImport = (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = (event) => {
            try {
                const json = JSON.parse(event.target?.result as string);
                if (json && typeof json === 'object') {
                    const appSettings = json.settings || json;
                    const localStorageSnapshot = json.localStorageSnapshot;

                    if (appSettings && (appSettings.profit || appSettings.hedging || appSettings.stopLoss || appSettings.system)) {
                        onRestoreSettings(appSettings);
                    }

                    if (localStorageSnapshot && typeof localStorageSnapshot === 'object') {
                        Object.entries(localStorageSnapshot).forEach(([k, v]) => {
                            if (typeof v === 'string') {
                                localStorage.setItem(k, v);
                            }
                        });
                    }

                    audioService.speak("全部配置与参数已成功恢复！系统将自动刷新");
                    setTimeout(() => {
                        window.location.reload();
                    }, 1500);
                } else {
                    audioService.speak("配置文件格式错误", true);
                }
            } catch (err) {
                console.error(err);
                audioService.speak("读取配置文件失败", true);
            }
        };
        reader.readAsText(file);
        e.target.value = '';
    };

    return (
        <div className="flex flex-col h-full bg-slate-900 text-slate-300 custom-scrollbar overflow-y-auto select-none relative">
            {/* Strategy Rules Modal */}
            <StrategyRulesModal 
                isOpen={showStrategy43Info} 
                onClose={() => setShowStrategy43Info(false)} 
            />

            {/* --- GLOBAL PROCESS GUARD (PINNED TOP) --- */}
            <GlobalProcessGuard 
                wakeLock={wakeLock}
                bgModeActive={bgModeActive}
                toggleWakeLock={toggleWakeLock}
                toggleBgMode={toggleBgMode}
            />

            {/* MODULE 1: PROFIT MANAGER */}
            <ModuleHeader id={1} icon={Target} title="止盈止损" subtitle="Profit & Stop Loss" active={expandedModule === 1} colorClass="bg-emerald-900/50 text-emerald-400" onClick={toggleModule} />
            {expandedModule === 1 && (
                <ProfitManagerModule 
                    settings={settings.profit} 
                    onChange={(k, v) => handleChange('profit', k, v)} 
                    updateNested={(sub, k, v) => updateNested('profit', sub, k, v)} 
                    onOpenSaviorLab={onOpenSaviorLab}
                />
            )}
            
            {/* MODULE 2: HEDGE GUARDIAN */}
            <ModuleHeader id={2} icon={Shield} title="防爆对冲" subtitle="Explosion-proof Hedge" active={expandedModule === 2} colorClass="bg-indigo-900/50 text-indigo-400" onClick={toggleModule} />
            {expandedModule === 2 && (
                <HedgeGuardianModule 
                    settings={settings.hedging} 
                    onChange={(k, v) => handleChange('hedging', k, v)} 
                />
            )}

            {/* MODULE 3: RESCUE TACTICS */}
            <ModuleHeader id={3} icon={AlertTriangle} title="防爆对冲盈利出局" subtitle="Hedge Profit Exit" active={expandedModule === 3} colorClass="bg-red-900/50 text-red-400" onClick={toggleModule} />
            {expandedModule === 3 && (
                <RescueTacticsModule 
                    settings={settings.stopLoss} 
                    onChange={(k, v) => {
                        if (k === 'fuseEnabled' && v && settings.stopLoss.staircaseAntiLiqEnabled) {
                            handleChange('stopLoss', 'fuseEnabled', false);
                            return;
                        }
                        handleChange('stopLoss', k, v);
                    }} 
                    toggleFeature={toggleModule3Feature}
                    onShowStrategyInfo={() => setShowStrategy43Info(true)}
                    slotTotalAmountU={staircaseSlotSummary.slotTotalAmountU}
                    hasLiveSlotTotal={staircaseSlotSummary.hasLiveSlotTotal}
                    detectedDirection={staircaseSlotSummary.detectedDirection}
                />
            )}

            {/* MODULE 4: AUTO PILOT */}
            <ModuleHeader id={4} icon={RefreshCw} title="自动交易" subtitle="Auto / Sim / Scan" active={expandedModule === 4} colorClass="bg-cyan-900/50 text-cyan-400" onClick={toggleModule} />
            {expandedModule === 4 && (
                <AutoPilotModule 
                    isSimulating={isSimulating} 
                    onToggleSim={onToggleSim} 
                    onOpenScanner={onOpenScanner} 
                    settings={settings}
                    onChange={(k, v) => handleChange('system', k, v)}
                />
            )}

            {/* MODULE 5: SYSTEM CORE */}
            <ModuleHeader id={5} icon={Settings} title="系统设置" subtitle="System Settings" active={expandedModule === 5} colorClass="bg-slate-700 text-slate-200" onClick={toggleModule} />
            {expandedModule === 5 && (
                <SystemCoreModule 
                    settings={settings.system} 
                    onChange={(k, v) => handleChange('system', k, v)} 
                    onOpenManual={onOpenManual}
                    onFactoryReset={onFactoryReset}
                    onExportSettings={handleExportSettings}
                    onImportSettings={handleFileImport}
                    onUpdateBinanceRealBalance={onUpdateBinanceRealBalance}
                    onUpdateOkxRealBalance={onUpdateOkxRealBalance}
                />
            )}

            {/* MODULE 6: USER GUIDE */}
            <ModuleHeader id={6} icon={BookOpen} title="新手必读" subtitle="User Guide & Manual" active={expandedModule === 6} colorClass="bg-indigo-600 text-white" onClick={toggleModule} />
            {expandedModule === 6 && (
                <UserGuideModule onOpenManual={onOpenManual} />
            )}

            {/* MODULE 7: BACKTESTER */}
            <ModuleHeader id={7} icon={History} title="历史回测" subtitle="Backtesting Engine" active={expandedModule === 7} colorClass="bg-amber-900/50 text-amber-400" onClick={toggleModule} />
            {expandedModule === 7 && (
                <BacktesterModule settings={settings} />
            )}

            {/* MODULE 8: SYSTEM MONITOR (LOGS & CACHE) */}
            <ModuleHeader id={8} icon={Terminal} title="日志监控" subtitle="System Logs & Monitor" active={expandedModule === 8} colorClass="bg-slate-800 text-emerald-400" onClick={toggleModule} />
            {expandedModule === 8 && (
                <ErrorBoundary moduleName="日志监控 (System Monitor)">
                    <SystemMonitorModule />
                </ErrorBoundary>
            )}

            {/* MODULE 9: SCOUT PRO WORKBENCH */}
            <ModuleHeader
                id={9}
                icon={Radar}
                title="侦察兵工作台"
                subtitle="Scout Radar & 6-Tier"
                active={expandedModule === 9}
                colorClass="bg-cyan-900/50 text-cyan-300"
                onClick={(id) => {
                    toggleModule(id);
                    if (expandedModule !== 9) {
                        setShowScoutProPanel(true);
                    }
                }}
            />
            {expandedModule === 9 && (
                <div className="p-3 bg-slate-950/80 border-b border-slate-800 space-y-2.5 text-xs">
                    <div className="p-2.5 rounded-lg bg-slate-900/90 border border-cyan-500/20 text-slate-300 leading-relaxed">
                        <div className="font-semibold text-cyan-300 mb-1">侦察兵四大功能分区 &amp; 搜人雷达</div>
                        <p className="text-[11px] text-slate-400">
                            支持全网搜索 OKX / 币安带单员（优先公开持仓免跟单直连）、3 分钟模拟盘零成本试跑、原版 vs 防爆仓双轨对比及 6 级版本激活。
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={() => setShowScoutProPanel(true)}
                        className="w-full py-2 px-3 rounded-lg bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold shadow-sm transition-all flex items-center justify-center gap-1.5"
                    >
                        <Radar className="w-3.5 h-3.5" />
                        打开侦察兵四大分区工作台
                    </button>
                </div>
            )}

            <ErrorBoundary moduleName="侦察兵统一控制台 (Scout Unified Hub)">
                <ScoutUnifiedHub
                    isOpen={showScoutProPanel}
                    onClose={() => setShowScoutProPanel(false)}
                    defaultTab="config"
                    getMarkPrice={(symbol) => priceRegistry.getPrice(symbol)}
                    systemSettings={settings.system}
                    onUpdateSystemSetting={(key, value) => handleChange('system', key, value)}
                    activePositions={activePositions}
                    activeTradeLogs={activeTradeLogs}
                    realPrices={realPrices}
                />
            </ErrorBoundary>
        </div>
    );
});

export default SettingsPanel;
