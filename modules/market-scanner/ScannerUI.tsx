
import React, { useState, useEffect, useMemo } from 'react';
import { usePersistedState } from '../../hooks/usePersistedState';
import { useScannerLogic } from './useScannerLogic';
import { ScanConfig, ScannerItem } from '../../components/Scanner/scannerTypes';
import List1_Selection from './components/List1_Selection';
import { StrategyItem } from '../../types';

import { BacktestMarketScannerModule } from '../backtester/mirrored/BacktestScannerUI';

interface Props {
    onCandidatesUpdate: (candidates: ScannerItem[]) => void;
    onInstantCandidatesUpdate?: (candidates: ScannerItem[]) => void;
    setChartData: (data: any) => void;
    directMode?: boolean;
    scanConfig: ScanConfig;
    setScanConfig: React.Dispatch<React.SetStateAction<ScanConfig>>;
    mode?: 'LIVE' | 'BACKTEST' | 'SMART';
    setMode?: (mode: 'LIVE' | 'BACKTEST' | 'SMART') => void;
    onStartBacktest?: (symbols: string[]) => void;
    isSyncing?: boolean;
    // Backtest Controls
    backtestProps?: any;
    // Strategy Props
    strategies?: StrategyItem[];
    selectedStrategyId?: string;
    onSelectStrategy?: (id: string) => void;
    onAddStrategy?: () => void;
    onDeleteStrategy?: (id: string) => void;
    onRenameStrategy?: (id: string, name: string) => void;
    onExportStrategy?: (id: string, customName?: string) => void;
    onImportStrategy?: (id: string, file: File) => void;
    isBackground?: boolean;
    activeStrategyId?: string;
    isScanAllowed?: boolean;
    isRotationEnabled?: boolean;
    rotationIntervalMinutes?: number;
    rotationTimeLeft?: number;
    onToggleRotation?: (enabled: boolean) => void;
    onChangeRotationInterval?: (minutes: number) => void;
    list2Results?: ScannerItem[];
    list3Results?: ScannerItem[];
    list3Config?: any;
    currentPrices?: Record<string, number>;
    executeTradeSafe?: (symbol: string, side: any, price: number, reason: string, signalTf?: string, signalCandle?: any, entryEmas?: any) => boolean;
}

export const MarketScannerModule: React.FC<Props> = (props) => {
    // If mode is BACKTEST, render the mirrored module directly
    if (props.mode === 'BACKTEST') {
        return (
            <BacktestMarketScannerModule 
                onCandidatesUpdate={props.onCandidatesUpdate}
                setChartData={props.setChartData}
                directMode={props.directMode}
                scanConfig={props.scanConfig}
                setScanConfig={props.setScanConfig}
                onStartBacktest={props.onStartBacktest}
                isSyncing={props.isSyncing}
                mode={props.mode}
                setMode={props.setMode}
                backtestProps={props.backtestProps}
            />
        );
    }

    return <LiveMarketScannerModule {...props} />;
};

const LiveMarketScannerModule: React.FC<Props> = ({ 
    onCandidatesUpdate, 
    onInstantCandidatesUpdate,
    setChartData, 
    directMode = false,
    scanConfig,
    setScanConfig,
    isSyncing = false,
    mode,
    setMode,
    backtestProps,
    strategies = [],
    selectedStrategyId = '',
    onSelectStrategy = () => {},
    onAddStrategy = () => {},
    onDeleteStrategy = () => {},
    onRenameStrategy = () => {},
    onExportStrategy,
    onImportStrategy,
    isBackground = false,
    activeStrategyId = '',
    isScanAllowed = true,
    isRotationEnabled = false,
    rotationIntervalMinutes = 5,
    rotationTimeLeft = 0,
    onToggleRotation = () => {},
    onChangeRotationInterval = () => {},
    list2Results = [],
    list3Results = [],
    list3Config = null,
    currentPrices = {},
    executeTradeSafe
}) => {
    // --- LOCAL UI STATE ---
    const [fixedModeView, setFixedModeView] = usePersistedState<'MONITOR' | 'SEARCH'>('SCANNER_FIXED_MODE_VIEW', 'MONITOR');
    const [scanInterval, setScanInterval] = usePersistedState('SCANNER_INTERVAL', 10);
    const [isPaused, setIsPaused] = usePersistedState<boolean>('SCANNER_PIPELINE_PAUSED', false);

    useEffect(() => {
        (window as any).IS_SCANNER_PIPELINE_PAUSED = isPaused;
        window.dispatchEvent(new CustomEvent('scanner_pipeline_pause_changed', { detail: { isPaused } }));
    }, [isPaused]);
    
    // Ref to track transferred symbols to prevent infinite loops
    const transferredSymbolsRef = React.useRef(new Set<string>());
    
    // --- LOGIC HOOK ---
    const customSymbolSet = useMemo(() => {
        const rawSyms = typeof scanConfig.customSymbols === 'string' ? scanConfig.customSymbols : '';
        return new Set(rawSyms.toUpperCase().split(',').map(s => s.trim()).filter(Boolean));
    }, [scanConfig.customSymbols]);
    
    // --- LIVE MODE LOGIC ---
    const { 
        list1, isScanning, scanStatusText, marketStats, nextScanTime, setNextScanTime, refreshList1Candidates, cancelScan,
        addToBlacklist, clearBlacklist,
        isMajorScanning, majorProgress, runMajorTrendDiscovery, majorTrendCandidates, cancelMajorScan
    } = useScannerLogic(scanConfig, customSymbolSet, fixedModeView, directMode, mode, selectedStrategyId, isScanAllowed);

    // --- EFFECT: Sync with Legacy System (Removed because we use onFilteredUpdate now) ---

    // --- EFFECT: Trigger Scan When Allowed transitions to true ---
    const hasScannedOnMountRef = React.useRef(false);
    const prevIsScanAllowedRef = React.useRef(isScanAllowed);
    const scanConfigRef = React.useRef(scanConfig);
    scanConfigRef.current = scanConfig;

    useEffect(() => {
        if (isScanAllowed && !isPaused) {
            const becameAllowed = !prevIsScanAllowedRef.current && isScanAllowed;
            if (!hasScannedOnMountRef.current) {
                hasScannedOnMountRef.current = true;
                if (!list1 || list1.length === 0) {
                    refreshList1Candidates(scanConfigRef.current, true);
                } else {
                    console.log(`[ScannerUI] Found cached list1 with ${list1.length} items. Skipping immediate scan on mount.`);
                }
            } else if (becameAllowed) {
                console.log(`[ScannerUI] isScanAllowed transitioned to true for strategy ${selectedStrategyId}. Running scan.`);
                refreshList1Candidates(scanConfigRef.current, false);
            }
        }
        prevIsScanAllowedRef.current = isScanAllowed;
    }, [isScanAllowed, isPaused, refreshList1Candidates, selectedStrategyId]);

    // --- EFFECT: Interval ---
    const isScanningRef = React.useRef(isScanning);
    useEffect(() => { isScanningRef.current = isScanning; }, [isScanning]);

    const refreshList1CandidatesRef = React.useRef(refreshList1Candidates);
    useEffect(() => { refreshList1CandidatesRef.current = refreshList1Candidates; }, [refreshList1Candidates]);

    useEffect(() => {
        if (isPaused) {
            setNextScanTime(0);
            return;
        }

        const activeStratId = typeof window !== 'undefined' ? localStorage.getItem('SCANNER_SELECTED_STRATEGY_ID') : '';
        const isBg = selectedStrategyId && activeStratId ? selectedStrategyId !== activeStratId : false;
        // 🚀 [中央行情总线零延迟并行通道]: 后台策略同样直接由中央总线极速驱动，无需15倍降频，实现所有策略全速并发运行
        const scale = 1;
        const intervalMs = scanInterval * 1000 * scale;
        
        const tick = () => {
            if (!isScanningRef.current) {
                console.log("[ScannerUI] Auto-refresh tick.");
                refreshList1CandidatesRef.current(scanConfigRef.current, false);
            }
            // Update next scan time after refresh
            const targetTime = Date.now() + intervalMs;
            setNextScanTime(prev => Math.abs(prev - targetTime) > 100 ? targetTime : prev);
        };

        const timer = setInterval(tick, intervalMs);
        
        // Only set initial next scan time if it's currently 0 or past
        const targetTime = Date.now() + intervalMs;
        setNextScanTime(prev => {
            if (prev <= Date.now()) return targetTime;
            return prev;
        });
        
        return () => clearInterval(timer);
    }, [scanInterval, isPaused, selectedStrategyId, isBackground]);

    // --- HANDLERS ---
    const handleToggleSymbol = (symbol: string) => { 
        const raw = symbol.replace('USDT', ''); 
        const newSet = new Set(customSymbolSet); 
        if (newSet.has(raw)) newSet.delete(raw); else newSet.add(raw); 
        setScanConfig(p => ({ ...p, customSymbols: Array.from(newSet).join(', ') })); 
    };

    const handleSelectAll = () => {
        const newSet = new Set(customSymbolSet);
        list1.forEach(item => newSet.add(item.symbol.replace('USDT', '')));
        setScanConfig(p => ({ ...p, customSymbols: Array.from(newSet).join(', ') }));
    };

    const handleDeselectAll = () => {
        const newSet = new Set(customSymbolSet);
        list1.forEach(item => newSet.delete(item.symbol.replace('USDT', '')));
        setScanConfig(p => ({ ...p, customSymbols: Array.from(newSet).join(', ') }));
    };

    const handleScan = () => {
        if (isScanning) {
            cancelScan();
            setIsPaused(true);
        } else {
            setIsPaused(false);
            refreshList1Candidates(scanConfig, true);
        }
    };

    const handleDeleteSymbol = (symbol: string) => {
        if (!symbol) return;
        
        // 1. Add to blacklist in hook
        addToBlacklist(symbol);
        
        // 2. Remove from custom symbols if it's there
        const raw = symbol.replace('USDT', '');
        if (scanConfig.customSymbols && typeof scanConfig.customSymbols === 'string') {
            const symbols = scanConfig.customSymbols.split(',').map(s => s.trim()).filter(Boolean);
            if (symbols.includes(raw)) {
                const updated = symbols.filter(s => s !== raw).join(', ');
                setScanConfig(p => ({ ...p, customSymbols: updated }));
            }
        } else if (customSymbolSet.has(raw)) {
            const newSet = new Set(customSymbolSet);
            newSet.delete(raw);
            setScanConfig(p => ({ ...p, customSymbols: Array.from(newSet).join(', ') }));
        }
    };

    const selectionElement = (
        <List1_Selection 
            scanConfig={scanConfig} setScanConfig={setScanConfig} 
            isScanning={isScanning} scanStatusText={isPaused ? "已暂停 (点击恢复)" : scanStatusText} 
            list1={list1} onScan={handleScan}
            isPaused={isPaused} setIsPaused={setIsPaused}
            fixedModeView={fixedModeView} setFixedModeView={setFixedModeView}
            scanInterval={scanInterval} setScanInterval={setScanInterval}
            customSymbolSet={customSymbolSet}
            onToggleSymbol={handleToggleSymbol} 
            onSelectAll={handleSelectAll}
            onDeselectAll={handleDeselectAll} 
            onDeleteSymbol={handleDeleteSymbol}
            onClearBlacklist={clearBlacklist}
            marketStats={marketStats}
            nextScanTime={nextScanTime}
            setChartData={setChartData}
            scannerMode={mode}
            setScannerMode={setMode}
            isMajorScanning={isMajorScanning}
            majorProgress={majorProgress}
            runMajorTrendDiscovery={runMajorTrendDiscovery}
            cancelMajorScan={cancelMajorScan}
            majorTrendCandidates={majorTrendCandidates}
            onFilteredUpdate={onCandidatesUpdate}
            onInstantCandidatesUpdate={onInstantCandidatesUpdate}
            directMode={directMode}
            backtestProps={backtestProps}
            strategies={strategies}
            selectedStrategyId={selectedStrategyId}
            activeStrategyId={activeStrategyId} 
            onSelectStrategy={onSelectStrategy}
            onAddStrategy={onAddStrategy}
            onDeleteStrategy={onDeleteStrategy}
            onRenameStrategy={onRenameStrategy}
            onExportStrategy={onExportStrategy}
            onImportStrategy={onImportStrategy}
            isRotationEnabled={isRotationEnabled}
            rotationIntervalMinutes={rotationIntervalMinutes}
            rotationTimeLeft={rotationTimeLeft}
            onToggleRotation={onToggleRotation}
            onChangeRotationInterval={onChangeRotationInterval}
            list2Results={list2Results}
            list3Results={list3Results}
            list3Config={list3Config}
            currentPrices={currentPrices}
            executeTradeSafe={executeTradeSafe}
        />
    );

    if (isBackground) {
        return <div className="hidden" aria-hidden="true">{selectionElement}</div>;
    }

    return selectionElement;
};
