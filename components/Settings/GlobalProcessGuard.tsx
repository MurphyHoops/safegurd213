import React, { useState, useEffect } from 'react';
import { ShieldCheck, Sun, Moon, Music, VolumeX, Globe, Trash2 } from 'lucide-react';
import {
    getIpWhitelistCount,
    clearIpWhitelist,
    MAX_IP_WHITELIST_SIZE,
    IP_WHITELIST_UPDATED_EVENT
} from '../../services/ipWhitelistService';
import { audioService } from '../../services/audioService';

interface Props {
    wakeLock: any;
    bgModeActive: boolean;
    toggleWakeLock: () => void;
    toggleBgMode: () => void;
}

export const GlobalProcessGuard: React.FC<Props> = ({ wakeLock, bgModeActive, toggleWakeLock, toggleBgMode }) => {
    const [ipCount, setIpCount] = useState<number>(() => getIpWhitelistCount());

    useEffect(() => {
        const update = () => setIpCount(getIpWhitelistCount());
        update();
        window.addEventListener(IP_WHITELIST_UPDATED_EVENT, update);
        return () => window.removeEventListener(IP_WHITELIST_UPDATED_EVENT, update);
    }, []);

    const handleClearWhitelist = () => {
        clearIpWhitelist();
        setIpCount(0);
        audioService.speak('已清空历史 IP 白名单', true);
    };

    return (
        <div className="p-3 bg-slate-950 border-b border-slate-800 shrink-0 space-y-2">
            <div className="flex items-center gap-2">
                <ShieldCheck size={14} className="text-emerald-400"/>
                <span className="text-xs font-bold text-white">系统运行保障 (Process Guard)</span>
            </div>
            <div className="grid grid-cols-2 gap-2">
                <button 
                    onClick={toggleWakeLock}
                    className={`flex items-center justify-center gap-2 py-2 rounded border transition-all ${wakeLock ? 'bg-yellow-900/30 border-yellow-500/50 text-yellow-400 shadow-[0_0_10px_rgba(234,179,8,0.2)]' : 'bg-slate-800 border-slate-700 text-slate-500 hover:bg-slate-700'}`}
                >
                    {wakeLock ? <Sun size={14} className="animate-pulse"/> : <Moon size={14}/>}
                    <span className="text-[10px] font-bold">{wakeLock ? '屏幕常亮: ON' : '屏幕常亮: OFF'}</span>
                </button>
                
                <button 
                    onClick={toggleBgMode}
                    className={`flex items-center justify-center gap-2 py-2 rounded border transition-all ${bgModeActive ? 'bg-blue-900/30 border-blue-500/50 text-blue-400 shadow-[0_0_10px_rgba(59,130,246,0.2)]' : 'bg-slate-800 border-slate-700 text-slate-500 hover:bg-slate-700'}`}
                >
                    {bgModeActive ? <Music size={14} className="animate-pulse"/> : <VolumeX size={14}/>}
                    <span className="text-[10px] font-bold">{bgModeActive ? '后台保活: ON' : '后台保活: OFF'}</span>
                </button>
            </div>
            <div className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-slate-900/80 border border-slate-800">
                <div className="flex items-center gap-1.5 text-[10px] text-slate-300">
                    <Globe size={11} className="text-cyan-400 shrink-0" />
                    <span>历史 IP 白名单 (LRU):</span>
                    <span className="font-mono font-bold text-cyan-300">{ipCount}/{MAX_IP_WHITELIST_SIZE}</span>
                </div>
                <button
                    type="button"
                    onClick={handleClearWhitelist}
                    className="px-1.5 py-0.5 rounded bg-slate-800 hover:bg-rose-950/70 text-slate-300 hover:text-rose-300 border border-slate-700 hover:border-rose-500/40 text-[9px] font-bold flex items-center gap-1 transition-colors cursor-pointer"
                    title="清空当前已收录的历史 IP 白名单"
                >
                    <Trash2 size={9} />
                    <span>清空历史 IP 白名单</span>
                </button>
            </div>
        </div>
    );
};
