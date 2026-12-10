import React, { useState, useEffect, useRef } from 'react';
import { Activity, RefreshCw, XCircle, CheckCircle, Zap } from 'lucide-react';
import { binanceWs } from '../services/binanceWs';
import { audioService } from '../services/audioService';

interface Props {
    networkStatus: 'healthy' | 'delayed' | 'disconnected' | 'unknown';
    isOnline?: boolean;
    compact?: boolean;
}

export const NetworkWidget: React.FC<Props> = ({ networkStatus, isOnline = true, compact = false }) => {
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [timeSinceDisconnect, setTimeSinceDisconnect] = useState(0);
    const [autoReconnect, setAutoReconnect] = useState<boolean>(() => {
        try {
            const saved = localStorage.getItem('BINANCE_AUTO_RECONNECT_ACTIVE');
            return saved !== null ? JSON.parse(saved) : true;
        } catch {
            return true;
        }
    });
    const [reconnectAttempts, setReconnectAttempts] = useState(0);
    const hasSpokenAlertRef = useRef(false);

    // Save auto-reconnect preference
    const handleToggleAutoReconnect = (e: React.MouseEvent) => {
        e.stopPropagation();
        const next = !autoReconnect;
        setAutoReconnect(next);
        try {
            localStorage.setItem('BINANCE_AUTO_RECONNECT_ACTIVE', JSON.stringify(next));
        } catch {}
        if (next) {
            audioService.speak("已开启币安网络异常自动重连");
        } else {
            audioService.speak("已关闭自动重连");
        }
    };

    const handleManualRefresh = (e?: React.MouseEvent) => {
        if (e) e.stopPropagation();
        setIsRefreshing(true);
        setReconnectAttempts(prev => prev + 1);
        binanceWs.forceReconnect();
        binanceWs.fetchRestPrices();
        setTimeout(() => setIsRefreshing(false), 1500);
    };

    const isDisconnected = !isOnline || networkStatus === 'disconnected';
    const isAbnormal = isDisconnected || networkStatus === 'delayed';

    const reconnectTimerRef = useRef<any>(null);
    const reconnectAttemptsRef = useRef<number>(0);

    // Track disconnect duration and manage audio alert
    useEffect(() => {
        let interval: any;
        if (isAbnormal) {
            interval = setInterval(() => {
                setTimeSinceDisconnect(prev => prev + 1);
            }, 1000);

            if (!hasSpokenAlertRef.current) {
                hasSpokenAlertRef.current = true;
                if (autoReconnect && isDisconnected) {
                    audioService.speak("检测到行情连接异常，已启动自动连接币安交易所", true);
                }
            }
        } else {
            setTimeSinceDisconnect(0);
            setReconnectAttempts(0);
            reconnectAttemptsRef.current = 0;
            hasSpokenAlertRef.current = false;
        }
        return () => clearInterval(interval);
    }, [isAbnormal, isDisconnected, autoReconnect]);

    // Active Auto-Reconnect Loop with Exponential Backoff (1s -> 2s -> 4s -> 8s -> 16s -> max 30s) + Jitter
    useEffect(() => {
        if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current);
            reconnectTimerRef.current = null;
        }

        if (isDisconnected && autoReconnect) {
            let cancelled = false;
            const scheduleNextReconnect = (initialDelayMs?: number) => {
                if (cancelled) return;
                const attempt = reconnectAttemptsRef.current;
                const expDelay = Math.min(1000 * Math.pow(2, Math.min(attempt, 5)), 30000);
                const jitter = Math.floor(Math.random() * 1000);
                const delay = initialDelayMs !== undefined ? initialDelayMs : expDelay + jitter;

                reconnectTimerRef.current = setTimeout(() => {
                    if (cancelled) return;
                    const nextAttempt = Math.min(reconnectAttemptsRef.current + 1, 10);
                    reconnectAttemptsRef.current = nextAttempt;
                    setReconnectAttempts(nextAttempt);
                    console.log(`[NetworkWidget] Auto-reconnecting to Binance exchange (Attempt ${nextAttempt})...`);
                    binanceWs.forceReconnect();
                    binanceWs.fetchRestPrices();
                    scheduleNextReconnect();
                }, delay);
            };

            // Give initial handshake 6s grace before starting exponential backoff loop
            scheduleNextReconnect(6000);

            return () => {
                cancelled = true;
                if (reconnectTimerRef.current) {
                    clearTimeout(reconnectTimerRef.current);
                    reconnectTimerRef.current = null;
                }
            };
        } else if (networkStatus === 'delayed' && autoReconnect) {
            // If only delayed, fetch REST fallback in background without killing WebSocket
            const delayedTimer = setInterval(() => {
                binanceWs.fetchRestPrices();
            }, 5000);
            return () => clearInterval(delayedTimer);
        }
    }, [isDisconnected, networkStatus, autoReconnect]);

    const getStatusConfig = () => {
        if (!isOnline || networkStatus === 'disconnected') {
            return {
                bg: 'bg-red-950/40',
                border: 'border-red-500/50',
                text: 'text-red-400',
                dot: 'bg-red-500',
                label: compact 
                    ? (autoReconnect ? `断线重连(${timeSinceDisconnect}s)` : `断开(${timeSinceDisconnect}s)`)
                    : (autoReconnect ? `自动重连币安中 (${timeSinceDisconnect}s/第${reconnectAttempts || 1}次)` : `币安连接断开 (${timeSinceDisconnect}s)`),
                icon: <XCircle size={11} className="text-red-400 shrink-0" />
            };
        }
        if (networkStatus === 'delayed') {
            return {
                bg: 'bg-amber-950/30',
                border: 'border-amber-500/40',
                text: 'text-amber-300',
                dot: 'bg-amber-400',
                label: compact ? '行情延迟' : (autoReconnect ? `行情延迟·正在自愈重连` : `行情存在延迟`),
                icon: <Activity size={11} className="text-amber-400 shrink-0" />
            };
        }
        return {
            bg: 'bg-emerald-950/30',
            border: 'border-emerald-500/30',
            text: 'text-emerald-400',
            dot: 'bg-emerald-400',
            label: compact ? '行情正常' : '币安行情已连接',
            icon: <CheckCircle size={11} className="text-emerald-400 shrink-0" />
        };
    };

    const config = getStatusConfig();

    if (compact) {
        return (
            <div 
                className={`flex items-center gap-1.5 px-1.5 py-0.5 rounded border transition-all select-none ${config.bg} ${config.border} ${
                    isAbnormal ? 'shadow-[0_0_10px_rgba(239,68,68,0.15)] animate-pulse' : ''
                }`}
                title="币安行情连接状态与自愈机制：检测到断网会自动重连"
            >
                <div className={`flex items-center gap-1 text-[9px] font-bold ${config.text}`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${config.dot} ${isAbnormal ? 'animate-ping' : ''}`} />
                    <span className="truncate">{config.label}</span>
                </div>

                <button
                    type="button"
                    onClick={handleToggleAutoReconnect}
                    className={`px-1 py-0.2 rounded text-[8px] font-bold border transition-colors flex items-center gap-0.5 ${
                        autoReconnect 
                            ? 'bg-indigo-950/60 text-indigo-300 border-indigo-500/40 hover:bg-indigo-900/80' 
                            : 'bg-slate-900 text-slate-500 border-slate-700 hover:text-slate-300'
                    }`}
                    title={autoReconnect ? "自动重连已开启（点击关闭）" : "自动重连已关闭（点击开启）"}
                >
                    <Zap size={7} className={autoReconnect ? "text-indigo-400 fill-indigo-400" : "text-slate-500"} />
                    <span>{autoReconnect ? "自愈:开" : "自愈:关"}</span>
                </button>

                <button
                    type="button"
                    onClick={handleManualRefresh}
                    disabled={isRefreshing}
                    className={`p-0.5 rounded text-[8px] font-bold border transition-all ${
                        isRefreshing
                            ? 'bg-slate-800 border-slate-700 text-slate-500 cursor-not-allowed'
                            : isAbnormal
                                ? 'bg-red-600 hover:bg-red-500 text-white border-red-400 animate-bounce'
                                : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:bg-slate-700 hover:text-white'
                    }`}
                    title="立即重连币安行情"
                >
                    <RefreshCw size={8} className={isRefreshing ? 'animate-spin' : ''} />
                </button>
            </div>
        );
    }

    return (
        <div 
            className={`flex items-center gap-1.5 px-2 py-0.5 rounded border transition-all select-none ${config.bg} ${config.border} ${
                isAbnormal ? 'shadow-[0_0_10px_rgba(239,68,68,0.15)] animate-pulse' : ''
            }`}
            title="币安交易所行情连接状态与自动自愈机制：当发现网络出问题时，自动连接币安交易所。"
        >
            {/* Status indicator */}
            <div className={`flex items-center gap-1 text-[10px] font-bold ${config.text}`}>
                <span className={`w-1.5 h-1.5 rounded-full ${config.dot} ${isAbnormal ? 'animate-ping' : ''}`} />
                <span className="truncate max-w-[170px]">{config.label}</span>
            </div>

            {/* Auto Reconnect Toggle Pill */}
            <button
                type="button"
                onClick={handleToggleAutoReconnect}
                className={`px-1 py-0.2 rounded text-[9px] font-bold border transition-colors flex items-center gap-0.5 ${
                    autoReconnect 
                        ? 'bg-indigo-950/60 text-indigo-300 border-indigo-500/40 hover:bg-indigo-900/80' 
                        : 'bg-slate-900 text-slate-500 border-slate-700 hover:text-slate-300'
                }`}
                title={autoReconnect ? "【自动连接币安】已激活：检测到断线或延迟将自动重连（点击关闭）" : "【自动连接币安】已关闭（点击开启）"}
            >
                <Zap size={8} className={autoReconnect ? "text-indigo-400 fill-indigo-400" : "text-slate-500"} />
                <span>{autoReconnect ? "自动连接:开" : "自动连接:关"}</span>
            </button>
            
            {/* Manual Reconnect Button */}
            <button
                type="button"
                onClick={handleManualRefresh}
                disabled={isRefreshing}
                className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-[9px] font-bold border transition-all ${
                    isRefreshing
                        ? 'bg-slate-800 border-slate-700 text-slate-500 cursor-not-allowed'
                        : isAbnormal
                            ? 'bg-red-600 hover:bg-red-500 text-white border-red-400 animate-bounce shadow-sm'
                            : 'bg-slate-800/80 border-slate-700 text-slate-300 hover:bg-slate-700 hover:text-white hover:border-slate-500'
                }`}
                title="立即强制重连币安交易所并同步最新行情"
            >
                <RefreshCw size={9} className={isRefreshing ? 'animate-spin' : ''} />
                <span>{isRefreshing ? '连接中' : '重连'}</span>
            </button>
        </div>
    );
};
