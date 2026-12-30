import React, { useState, useEffect } from 'react';
import { Key, ShieldCheck, ShieldAlert, Loader2, X, Globe, Copy, RefreshCw, ChevronDown, ChevronRight } from 'lucide-react';
import { audioService } from '../../../services/audioService';
import { OkxWhitelistIpAlert } from '../../../components/scout/OkxWhitelistIpAlert';
import { resolveApiUrl, formatFetchErrorMessage } from '../../../src/utils/apiFetch';

interface Props {
    settings: any;
    onChange: (key: string, value: any) => void;
    onUpdateBinanceRealBalance?: (balance: number, realPositions?: any[]) => void;
    onUpdateOkxRealBalance?: (equity: number, available: number, realPositions?: any[]) => void;
}

export const ApiConfigPanel: React.FC<Props> = ({ settings, onChange, onUpdateBinanceRealBalance, onUpdateOkxRealBalance }) => {
    const [isValidating, setIsValidating] = useState(false);
    const [isValidatingOkx, setIsValidatingOkx] = useState(false);
    const [validationResult, setValidationResult] = useState<{
        show: boolean;
        success: boolean;
        message: string;
        marginBalance?: number;
        exchange?: 'BINANCE' | 'OKX';
        okxSeenIp?: string | null;
        expectedEgressIp?: string | null;
    } | null>(null);

    const [serverIp, setServerIp] = useState<string>('');
    const [isLoadingIp, setIsLoadingIp] = useState<boolean>(false);
    const [copied, setCopied] = useState<boolean>(false);

    const [manualTransferAmount, setManualTransferAmount] = useState<string>('100');
    const [isTransferringManual, setIsTransferringManual] = useState<boolean>(false);

    const [showBinanceConfig, setShowBinanceConfig] = useState<boolean>(true);
    const [showOkxConfig, setShowOkxConfig] = useState<boolean>(true);

    const activeExchange: 'BINANCE' | 'OKX' = settings.activeExchange || 'BINANCE';
    const isOkxSimulated = !!settings.okxSimulated;
    const hasBinanceKeys = Boolean(settings.binanceApiKey?.trim() && settings.binanceApiSecret?.trim());
    const hasOkxKeys = Boolean(
        settings.okxApiKey?.trim() && settings.okxApiSecret?.trim() && settings.okxPassphrase?.trim()
    );

    const handleManualTransfer = async (direction: 'futures_to_spot' | 'spot_to_futures') => {
        const amount = parseFloat(manualTransferAmount);
        if (isNaN(amount) || amount <= 0) {
            alert("请输入大于 0.00 的有效划转金额！");
            return;
        }

        if (!settings.binanceApiKey || !settings.binanceApiSecret) {
            setValidationResult({
                show: true,
                success: false,
                message: '❌ 请先输入 API Key 和 Secret Key！'
            });
            return;
        }

        setIsTransferringManual(true);
        audioService.speak("正在提交资产划转申请，请稍候...");

        try {
            const type = direction === 'futures_to_spot' ? 'UMFUTURE_MAIN' : 'MAIN_UMFUTURE';
            const response = await fetch('/api/binance/transfer', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    apiKey: settings.binanceApiKey,
                    apiSecret: settings.binanceApiSecret,
                    asset: 'USDT',
                    amount: amount,
                    type: type
                })
            });

            const data = await response.json();
            if (response.ok && data.success) {
                setValidationResult({
                    show: true,
                    success: true,
                    message: `🟢 划转成功！\n\n• 方向: ${direction === 'futures_to_spot' ? '【合约 ➡️ 现货】' : '【现货 ➡️ 合约】'}\n• 币种: USDT\n• 金额: ${amount.toFixed(2)} USDT\n• 流水号 (TranId): ${data.tranId}\n\n资金到账可能需要数秒延迟。`
                });
                audioService.speak(`手动划转成功，已划转 ${amount} 美元`);
                // Force a sync to update balances
                setTimeout(() => handleValidate(true), 1500);
            } else {
                setValidationResult({
                    show: true,
                    success: false,
                    message: `❌ 划转失败！\n\n原因: ${data.error || '未知网络原因'}`
                });
                audioService.speak("资金划转失败，请查看 API 校验报错");
            }
        } catch (e: any) {
            setValidationResult({
                show: true,
                success: false,
                message: `❌ 划转连接异常: ${e.message || e}`
            });
            audioService.speak("资金划转发生异常");
        } finally {
            setIsTransferringManual(false);
        }
    };

    const fetchServerIp = async () => {
        setIsLoadingIp(true);
        try {
            const res = await fetch('/api/server-ip');
            const data = await res.json();
            if (data.success) {
                setServerIp(data.ip);
            } else {
                setServerIp('获取失败');
            }
        } catch (e) {
            setServerIp('获取异常');
        } finally {
            setIsLoadingIp(false);
        }
    };

    useEffect(() => {
        fetchServerIp();
    }, []);

    const handleCopyIp = () => {
        if (!serverIp || serverIp === '获取失败' || serverIp === '获取异常') return;
        navigator.clipboard.writeText(serverIp);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
        audioService.speak('已复制服务器 IP');
    };

    const [isResettingRateLimit, setIsResettingRateLimit] = useState(false);

    const handleResetRateLimit = async () => {
        setIsResettingRateLimit(true);
        audioService.speak("正在解除币安限频锁定...");
        try {
            const res = await fetch('/api/binance/reset-rate-limit', { method: 'POST' });
            const data = await res.json();
            if (data.success) {
                setValidationResult({
                    show: true,
                    success: true,
                    message: "🟢 " + data.message
                });
                audioService.speak("已成功解除币安限频锁定");
            } else {
                setValidationResult({
                    show: true,
                    success: false,
                    message: "❌ 解除限频失败: " + (data.error || '未知错误')
                });
            }
        } catch (e: any) {
            setValidationResult({
                show: true,
                success: false,
                message: "❌ 解除限频请求异常: " + (e?.message || e)
            });
        } finally {
            setIsResettingRateLimit(false);
        }
    };

    const handleValidate = async (silent = false) => {
        if (!settings.binanceApiKey || !settings.binanceApiSecret) {
            if (!silent) {
                setValidationResult({
                    show: true,
                    success: false,
                    message: '❌ 请先在左侧输入 API Key 和 Secret Key！'
                });
                audioService.speak('请输入币安 API 密钥', true);
            }
            return;
        }

        if (!silent) {
            setIsValidating(true);
            audioService.speak('正在校验币安 API 连接');
        }

        const timeoutMs = silent ? 16000 : 14000;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timedOut = false;
        const timeoutTimer = controller
            ? window.setTimeout(() => {
                  timedOut = true;
                  controller.abort();
              }, timeoutMs)
            : null;

        try {
            const response = await fetch(resolveApiUrl('/api/binance/validate-and-balance'), {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    apiKey: (settings.binanceApiKey || '').trim(),
                    apiSecret: (settings.binanceApiSecret || '').trim(),
                    force: !silent,
                    bypassCache: !silent
                }),
                ...(controller ? { signal: controller.signal } : {})
            });

            const rawText = await response.text();
            let data: any = {};
            try {
                data = JSON.parse(rawText);
            } catch (e) {
                data = {
                    success: false,
                    error: response.status === 502 || response.status === 503 || response.status === 504 
                        ? '服务节点正在连接就绪中，请稍候 2 秒后再次点击校验' 
                        : (rawText && rawText.length < 150 ? rawText : '网络通信瞬时中断，请重试')
                };
            }
            if (response.ok && data.success) {
                if (!silent) {
                    const msgTitle = data.message || 'API 校验连接成功！';
                    const walletVal = typeof data.walletBalance === 'number' ? data.walletBalance.toFixed(2) : '0.00';
                    const marginVal = typeof data.marginBalance === 'number' ? data.marginBalance.toFixed(2) : '0.00';
                    const rateLimitNote = data.rateLimited 
                        ? `\n⚠️ [出口限频提示] 当前网络出口受限，已使用本地缓存数据 (${data.remainingSeconds || 0} 秒后解封)` 
                        : '';
                    const directFallbackNote =
                        data.usedDirectFallback && !String(msgTitle).includes('回退直连')
                            ? '\n⚠️ [代理回退提示] 当前代理超时或连接失败，本次只读校验已自动回退直连成功'
                            : '';
                    setValidationResult({
                        show: true,
                        success: true,
                        message: `🟢 ${msgTitle}\n• 钱包总可用余额: ${walletVal} USDT\n• 币安合约保证金: ${marginVal} USDT${rateLimitNote}${directFallbackNote}`,
                        marginBalance: typeof data.marginBalance === 'number' ? data.marginBalance : 0
                    });
                    audioService.speak('API 校验成功！');
                } else {
                    console.log(`🛡️ [System API Sync] Successfully synced Binance Balance in background: ${data.marginBalance} USDT, active positions: ${data.activePositions?.length || 0}`);
                }

                // Trigger callback to display it above the account display bar's balance and positions list
                if (onUpdateBinanceRealBalance && typeof data.marginBalance === 'number') {
                    onUpdateBinanceRealBalance(data.marginBalance, data.activePositions || []);
                }
            } else {
                if (!silent) {
                    const failReason = data.error || (response.status === 418 || response.status === 429 
                        ? '币安官方出口限频保护中 (HTTP 418)，请稍候再试' 
                        : '网络通信中断或密钥无效');
                    setValidationResult({
                        show: true,
                        success: false,
                        message: `❌ 校验未通过: ${failReason}`
                    });
                    audioService.speak('API 校验失败', true);
                }
            }
        } catch (err: any) {
            if (!silent) {
                const detail = timedOut || err?.name === 'AbortError'
                    ? `币安 API 校验超时 (${Math.round(timeoutMs / 1000)}秒)：可能是本地代理阻塞、DNS 解析缓慢或本地服务连接繁忙，请检查网络/代理后重试`
                    : formatFetchErrorMessage(err, '校验连接异常，请稍后重试');
                setValidationResult({
                    show: true,
                    success: false,
                    message: `❌ 校验发生网络异常: ${detail}`
                });
                audioService.speak('API 连接异常', true);
            }
        } finally {
            if (timeoutTimer !== null) {
                window.clearTimeout(timeoutTimer);
            }
            if (!silent) {
                setIsValidating(false);
            }
        }
    };

    const handleValidateOkx = async () => {
        const apiKey = (settings.okxApiKey || '').trim();
        const apiSecret = (settings.okxApiSecret || '').trim();
        const passphrase = (settings.okxPassphrase || '').trim();

        if (!apiKey || !apiSecret || !passphrase) {
            setValidationResult({
                show: true,
                success: false,
                exchange: 'OKX',
                message: '❌ 请先完整填写欧易 OKX API Key、Secret Key 与 Passphrase！'
            });
            audioService.speak('请完整填写欧易 API 密钥与密码', true);
            return;
        }

        setIsValidatingOkx(true);
        audioService.speak('正在校验欧易 OKX 统一账户连接');

        const timeoutMs = 14000;
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        let timedOut = false;
        const timeoutTimer = controller
            ? window.setTimeout(() => {
                  timedOut = true;
                  controller.abort();
              }, timeoutMs)
            : null;

        try {
            const response = await fetch(resolveApiUrl('/api/okx/account'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    apiKey,
                    apiSecret,
                    passphrase,
                    isSimulated: isOkxSimulated
                }),
                ...(controller ? { signal: controller.signal } : {})
            });

            const rawText = await response.text();
            let data: any = {};
            try {
                data = JSON.parse(rawText);
            } catch (_) {
                data = { success: false, error: rawText || '欧易响应解析异常' };
            }

            if (response.ok && data.success) {
                const equity = typeof data.marginBalance === 'number' ? data.marginBalance : 0;
                const available = typeof data.availableBalance === 'number' ? data.availableBalance : equity;
                const posCount = Array.isArray(data.activePositions) ? data.activePositions.length : 0;
                const directFallbackNote = data.usedDirectFallback
                    ? '\n⚠️ [代理回退提示] 当前代理超时或连接失败，本次只读校验已自动回退直连成功'
                    : '';

                setValidationResult({
                    show: true,
                    success: true,
                    exchange: 'OKX',
                    marginBalance: equity,
                    message: `🟢 欧易 OKX ${isOkxSimulated ? '模拟盘' : '实盘'}连接校验成功！\n• 可用 USDT 余额: ${available.toFixed(2)} USDT\n• 统一账户总权益: ${equity.toFixed(2)} USDT\n• 当前活跃 SWAP 持仓: ${posCount} 个${directFallbackNote}`
                });
                audioService.speak('欧易 API 校验成功');

                if (onUpdateOkxRealBalance) {
                    onUpdateOkxRealBalance(equity, available, data.activePositions || []);
                }
            } else {
                setValidationResult({
                    show: true,
                    success: false,
                    exchange: 'OKX',
                    okxSeenIp: data?.okxSeenIp || null,
                    expectedEgressIp: data?.expectedEgressIp || null,
                    message: `❌ 欧易 OKX 校验失败: ${data.error || '密钥或 Passphrase 无效'}`
                });
                audioService.speak('欧易 API 校验失败', true);
            }
        } catch (err: any) {
            const detail = timedOut || err?.name === 'AbortError'
                ? `欧易 OKX 校验超时 (${Math.round(timeoutMs / 1000)}秒)：可能是本地代理阻塞、DNS 解析缓慢或本地服务连接繁忙，请检查网络/代理后重试`
                : formatFetchErrorMessage(err, '欧易连接异常，请稍后重试');
            setValidationResult({
                show: true,
                success: false,
                exchange: 'OKX',
                message: `❌ 欧易 OKX 连接异常: ${detail}`
            });
            audioService.speak('欧易 API 连接异常', true);
        } finally {
            if (timeoutTimer !== null) {
                window.clearTimeout(timeoutTimer);
            }
            setIsValidatingOkx(false);
        }
    };

    return (
        <div>
            {/* 0. 全局开仓平台总闸开关（外露展示，不折叠） */}
            <div className="mb-3 bg-slate-950/75 border border-cyan-500/35 rounded-lg p-2.5 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                    <span className="text-[10px] font-bold text-cyan-400 uppercase tracking-wider">
                        0. 全局开仓平台总闸 (Active Exchange)
                    </span>
                    <span className="text-[9px] text-slate-400">与顶栏及侦察兵总闸实时同步</span>
                </div>
                <div className="grid grid-cols-2 gap-1.5">
                    <button
                        type="button"
                        onClick={() => {
                            onChange('activeExchange', 'BINANCE');
                            audioService.speak('全局开仓平台已切换为币安', true);
                        }}
                        className={`py-2 px-2 rounded text-[10px] font-black border transition-all cursor-pointer flex items-center justify-center gap-1 ${
                            activeExchange === 'BINANCE'
                                ? 'bg-amber-950/65 border-amber-500/75 text-amber-200 shadow-[0_0_10px_rgba(245,158,11,0.18)]'
                                : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                        }`}
                    >
                        <span>🟡</span>
                        <span>币安平台开仓 (Binance)</span>
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            onChange('activeExchange', 'OKX');
                            audioService.speak(isOkxSimulated ? '全局开仓平台已切换为欧易模拟盘' : '全局开仓平台已切换为欧易', true);
                        }}
                        className={`py-2 px-2 rounded text-[10px] font-black border transition-all cursor-pointer flex items-center justify-center gap-1 ${
                            activeExchange === 'OKX'
                                ? 'bg-sky-950/65 border-sky-500/75 text-sky-200 shadow-[0_0_10px_rgba(56,189,248,0.18)]'
                                : 'bg-slate-900/70 border-slate-800 text-slate-400 hover:text-slate-200 hover:border-slate-700'
                        }`}
                    >
                        <span>⚫</span>
                        <span>{isOkxSimulated ? '欧易平台开仓 (OKX · 模拟盘)' : '欧易平台开仓 (OKX)'}</span>
                    </button>
                </div>
                <p className="text-[9.5px] text-slate-400 leading-relaxed">
                    全局开仓总闸：点选币安即在币安平台开仓，点选欧易即在欧易平台开仓（侦察兵若选“跟随当前主平台”亦受此开关控制）。
                </p>
                {activeExchange === 'OKX' && !hasOkxKeys && (
                    <div className="px-2 py-1.5 rounded bg-rose-950/60 border border-rose-500/60 text-rose-200 text-[10px] font-bold">
                        ⚠️ 请先在下方「欧易主账号 API」中填写密钥
                    </div>
                )}
            </div>

            {/* 1. 币安（Binance）主账号 API 配置（独立卡片，可独立折叠） */}
            <div className="rounded-lg bg-slate-950/50 border border-amber-500/25 overflow-hidden mb-3">
                <button
                    type="button"
                    onClick={() => setShowBinanceConfig((v) => !v)}
                    className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-slate-900/60 transition-colors cursor-pointer"
                >
                    <div className="flex items-center gap-1.5 text-[10px] font-bold text-amber-300 uppercase">
                        {showBinanceConfig ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <Key size={10} />
                        <span>1. 币安（Binance）主账号 API 配置</span>
                    </div>
                    <span className="text-[9.5px] text-slate-400">
                        {hasBinanceKeys ? '🟢 已配置' : '⚪ 未配置'}
                    </span>
                </button>

                {showBinanceConfig && (
                    <div className="px-2.5 pb-2.5 pt-2 border-t border-slate-800/70">
                        {/* Split row: Inputs on Left, Validation Button on Right */}
                        <div className="grid grid-cols-12 gap-2 items-start">
                            <div className="col-span-8 space-y-2">
                                <div>
                                    <label className="text-[10px] text-slate-500 block mb-0.5">Binance API Key</label>
                                    <input 
                                        type="text" 
                                        className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white focus:border-amber-500 outline-none"
                                        value={settings.binanceApiKey || ''}
                                        onChange={(e) => onChange('binanceApiKey', e.target.value)}
                                        placeholder="Enter Binance API Key"
                                    />
                                </div>
                                <div>
                                    <label className="text-[10px] text-slate-500 block mb-0.5">Binance Secret Key</label>
                                    <input 
                                        type="password" 
                                        className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white focus:border-amber-500 outline-none"
                                        value={settings.binanceApiSecret || ''}
                                        onChange={(e) => onChange('binanceApiSecret', e.target.value)}
                                        placeholder="Enter Secret Key"
                                    />
                                </div>
                            </div>
                            <div className="col-span-4 flex flex-col h-full justify-end pt-4">
                                <div className="flex flex-col gap-1.5">
                                    <button
                                        onClick={() => handleValidate(false)}
                                        disabled={isValidating}
                                        className={`w-full py-3 px-2 rounded font-bold text-[11px] flex flex-col items-center justify-center gap-1 transition-all active:scale-95 border cursor-pointer
                                            ${isValidating 
                                                ? 'bg-indigo-900/30 border-indigo-700/50 text-indigo-300' 
                                                : 'bg-gradient-to-b from-indigo-900/40 to-indigo-900/10 hover:from-indigo-800/50 hover:to-indigo-800/20 border-indigo-500/30 hover:border-indigo-500/60 text-indigo-200'
                                            }`}
                                    >
                                        {isValidating ? (
                                            <>
                                                <Loader2 size={16} className="animate-spin text-indigo-400" />
                                                <span>正在校验</span>
                                            </>
                                        ) : (
                                            <>
                                                <ShieldCheck size={16} className="text-indigo-400" />
                                                <span>API 校验</span>
                                            </>
                                        )}
                                    </button>
                                    <button
                                        onClick={handleResetRateLimit}
                                        disabled={isResettingRateLimit}
                                        className="w-full py-2 px-1 bg-amber-950/40 hover:bg-amber-900/60 active:scale-95 text-amber-300 text-[10px] font-bold rounded border border-amber-800/50 transition-colors flex items-center justify-center gap-1 disabled:opacity-50"
                                        title="一键解除由于 -1003 / 418 / 429 限频导致的挂起与暂停锁"
                                    >
                                        {isResettingRateLimit ? <Loader2 size={12} className="animate-spin" /> : '🔓 解除限频锁定'}
                                    </button>
                                </div>
                            </div>
                        </div>

                        {/* Outbound IP Whitelist Display & Cloud Tip */}
                        <div className="mt-3 bg-slate-950/60 border border-slate-800/80 rounded p-2.5 space-y-1.5">
                            <div className="flex items-center justify-between gap-2">
                                <div className="flex items-center gap-1.5 text-slate-400">
                                    <Globe size={13} className="text-indigo-400 shrink-0" />
                                    <div className="flex flex-col">
                                        <span className="text-[9px] text-slate-400 font-medium">服务器出口 IP (云端当前节点)</span>
                                        <span className="text-[11px] font-mono font-bold text-amber-300">
                                            {isLoadingIp ? '获取中...' : serverIp || '未知'}
                                        </span>
                                    </div>
                                </div>
                                <div className="flex items-center gap-1 shrink-0">
                                    <button
                                        type="button"
                                        onClick={fetchServerIp}
                                        disabled={isLoadingIp}
                                        className="p-1 text-slate-500 hover:text-indigo-400 hover:bg-slate-800 rounded transition-colors"
                                        title="重新获取"
                                    >
                                        <RefreshCw size={11} className={isLoadingIp ? "animate-spin" : ""} />
                                    </button>
                                    {serverIp && serverIp !== '获取失败' && serverIp !== '获取异常' && (
                                        <button
                                            type="button"
                                            onClick={handleCopyIp}
                                            className="px-1.5 py-0.5 bg-slate-800 hover:bg-slate-700 active:scale-95 text-indigo-300 hover:text-white rounded text-[9px] font-bold flex items-center gap-1 transition-all"
                                        >
                                            <Copy size={9} />
                                            <span>{copied ? '已复制' : '复制 IP'}</span>
                                        </button>
                                    )}
                                </div>
                            </div>
                            <div className="text-[9px] text-slate-400 leading-normal bg-indigo-950/20 p-1.5 rounded border border-indigo-900/30">
                                💡 <span className="font-bold text-indigo-300">防 -2015 报错建议：</span>云端环境出口 IP 属于动态网段（当前为 <span className="font-mono text-amber-300 font-bold">{serverIp || '34.34.226.189'}</span>）。建议登录币安 API 管理中心：<br/>
                                1. 将 IP 访问限制设置为 <span className="font-bold text-emerald-400">【无 IP 限制 (Unrestricted)】</span>（最稳定推荐）；<br/>
                                2. 务必勾选 <span className="font-bold text-emerald-400">【允许合约 (Enable Futures)】</span> 交易权限。
                            </div>
                        </div>
                    </div>
                )}
            </div>

            {/* 2. 欧易（OKX）主账号 API 配置（独立卡片，可独立折叠，仅留欧易专属配置） */}
            <div className="rounded-lg bg-slate-950/50 border border-sky-500/25 overflow-hidden mb-3">
                <button
                    type="button"
                    onClick={() => setShowOkxConfig((v) => !v)}
                    className="w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left hover:bg-slate-900/60 transition-colors cursor-pointer"
                >
                    <div className="flex items-center gap-1.5 text-[10px] font-bold text-sky-400 uppercase">
                        {showOkxConfig ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <Key size={10} />
                        <span>2. 欧易（OKX）主账号 API 配置</span>
                    </div>
                    <div className="flex items-center gap-1.5">
                        {isOkxSimulated && (
                            <span className="px-1.5 py-0.5 rounded text-[8.5px] font-bold bg-sky-950/70 text-sky-300 border border-sky-700/60">
                                模拟盘免IP告警
                            </span>
                        )}
                        <span className="text-[9.5px] text-slate-400">
                            {hasOkxKeys ? '🟢 已配置' : '⚪ 未配置'}
                        </span>
                    </div>
                </button>

                {showOkxConfig && (
                    <div className="px-2.5 pb-2.5 pt-2 border-t border-slate-800/70 space-y-2">
                        <div className="grid grid-cols-12 gap-2 items-start">
                            <div className="col-span-8 space-y-2">
                                <div>
                                    <label className="text-[10px] text-slate-500 block mb-0.5">OKX API Key</label>
                                    <input
                                        type="text"
                                        className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white focus:border-sky-500 outline-none"
                                        value={settings.okxApiKey || ''}
                                        onChange={(e) => onChange('okxApiKey', e.target.value)}
                                        placeholder="Enter OKX API Key"
                                    />
                                </div>
                                <div>
                                    <label className="text-[10px] text-slate-500 block mb-0.5">OKX Secret Key</label>
                                    <input
                                        type="password"
                                        className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white focus:border-sky-500 outline-none"
                                        value={settings.okxApiSecret || ''}
                                        onChange={(e) => onChange('okxApiSecret', e.target.value)}
                                        placeholder="Enter OKX Secret Key"
                                    />
                                </div>
                                <div>
                                    <label className="text-[10px] text-slate-500 block mb-0.5">OKX Passphrase (API密码)</label>
                                    <input
                                        type="password"
                                        className="w-full bg-slate-800 border border-slate-700 rounded px-2 py-1 text-xs text-white focus:border-sky-500 outline-none"
                                        value={settings.okxPassphrase || ''}
                                        onChange={(e) => onChange('okxPassphrase', e.target.value)}
                                        placeholder="Enter OKX Passphrase"
                                    />
                                </div>
                            </div>
                            <div className="col-span-4 flex flex-col justify-end pt-4 gap-2">
                                <button
                                    type="button"
                                    onClick={handleValidateOkx}
                                    disabled={isValidatingOkx}
                                    className={`w-full py-3 px-2 rounded font-bold text-[11px] flex flex-col items-center justify-center gap-1 transition-all active:scale-95 border cursor-pointer ${
                                        isValidatingOkx
                                            ? 'bg-sky-900/30 border-sky-700/50 text-sky-300'
                                            : 'bg-gradient-to-b from-sky-900/40 to-sky-900/10 hover:from-sky-800/50 hover:to-sky-800/20 border-sky-500/30 hover:border-sky-500/60 text-sky-200'
                                    }`}
                                >
                                    {isValidatingOkx ? (
                                        <>
                                            <Loader2 size={16} className="animate-spin text-sky-400" />
                                            <span>正在校验</span>
                                        </>
                                    ) : (
                                        <>
                                            <ShieldCheck size={16} className="text-sky-400" />
                                            <span>OKX 校验</span>
                                        </>
                                    )}
                                </button>
                            </div>
                        </div>

                        <label className="flex items-center justify-between bg-slate-900/60 border border-slate-800 rounded px-2.5 py-2 cursor-pointer select-none">
                            <div>
                                <span className="text-[10px] font-bold text-slate-200 block">使用欧易模拟盘 (x-simulated-trading)</span>
                                <span className="text-[9px] text-slate-500">与侦察兵欧易主账号配置实时双向同步保存</span>
                            </div>
                            <input
                                type="checkbox"
                                checked={isOkxSimulated}
                                onChange={(e) => onChange('okxSimulated', e.target.checked)}
                                className="w-4 h-4 accent-sky-500 cursor-pointer"
                            />
                        </label>

                        <div className="text-[9px] text-sky-300/90 leading-normal bg-sky-950/25 p-2 rounded border border-sky-800/40">
                            💡 <span className="font-bold">欧易模拟盘免打扰规则：</span>欧易模拟盘模式下系统将<span className="font-bold text-emerald-300">自动屏蔽服务器出口 IP 变化告警弹窗</span>（含顶部模拟提示角标），无需加白 IP 即可直接实盘联调欧易模拟盘与余额同步。
                        </div>
                    </div>
                )}
            </div>

            {/* 实盘交易模式总开关 */}
            <div className="pt-2 border-t border-slate-800/60 mt-1">
                <div className="flex items-center justify-between">
                    <div>
                        <span className="text-[10px] font-bold text-slate-300">实盘交易模式 (Real API Trading)</span>
                        <p className="text-[9px] text-slate-500 leading-normal">
                            {settings.realTrading
                                ? `🟢 当前为 API 实盘对接模式，默认指令路由至${activeExchange === 'OKX' ? '欧易 OKX' : '币安'}`
                                : '⚪ 当前为本地模拟盘模式（若开启上方欧易模拟盘，将自动联调欧易模拟接口）'}
                        </p>
                    </div>
                    <div 
                        onClick={() => {
                            const newVal = !settings.realTrading;
                            onChange('realTrading', newVal);
                            if (newVal) {
                                audioService.speak("实盘交易模式已开启，请确保API密钥正确填写");
                            } else {
                                audioService.speak("已切回模拟交易模式");
                            }
                        }} 
                        className={`w-10 h-5 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${settings.realTrading ? 'bg-emerald-600' : 'bg-slate-700'}`}
                    >
                        <div className={`w-4 h-4 bg-white rounded-full shadow transition-transform ${settings.realTrading ? 'translate-x-5' : 'translate-x-0'}`}/>
                    </div>
                </div>
            </div>

            {/* 合约与现货资金划转管理 */}
            <div className="pt-3 border-t border-slate-800/60 mt-3 space-y-3">
                <div>
                    <span className="text-xs font-bold text-slate-300">⚙️ 合约与现货资金划转 (Asset Transfer)</span>
                    <p className="text-[10px] text-slate-500 leading-normal">
                        币安主账户内资金互转，不产生手续费。支持手动互转与智能超额自动归集。
                    </p>
                </div>

                {/* 自动资金划转开关与规则 */}
                <div className="bg-slate-900/50 p-3 rounded-lg border border-slate-800 space-y-3">
                    <div className="flex items-center justify-between">
                        <div>
                            <span className="text-[11px] font-bold text-slate-200">🤖 开启超额自动划转</span>
                            <p className="text-[10px] text-slate-500">当合约余额充裕时，自动归集收益至现货</p>
                        </div>
                        <div 
                            onClick={() => {
                                const newVal = !settings.enableAutoTransfer;
                                onChange('enableAutoTransfer', newVal);
                                if (newVal) {
                                    audioService.speak("已开启超额自动划转功能");
                                } else {
                                    audioService.speak("已关闭超额自动划转功能");
                                }
                            }} 
                            className={`w-10 h-5 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${settings.enableAutoTransfer ? 'bg-emerald-600' : 'bg-slate-700'}`}
                        >
                            <div className={`w-4 h-4 bg-white rounded-full shadow transition-transform ${settings.enableAutoTransfer ? 'translate-x-5' : 'translate-x-0'}`}/>
                        </div>
                    </div>

                    {settings.enableAutoTransfer && (
                        <div className="grid grid-cols-2 gap-3 pt-2 border-t border-slate-800/60 animate-in slide-in-from-top-1 duration-150">
                            <div className="space-y-1">
                                <label className="text-[11px] text-slate-400 font-medium">当合约账户金额 ＞</label>
                                <div className="relative flex items-center">
                                    <input 
                                        type="number" 
                                        value={settings.autoTransferThreshold || 1000}
                                        onChange={(e) => onChange('autoTransferThreshold', parseFloat(e.target.value) || 0)}
                                        className="w-full py-1 px-2 text-xs bg-slate-950 border border-slate-800 rounded font-bold text-slate-200 focus:outline-none focus:border-cyan-600"
                                        placeholder="1000"
                                    />
                                    <span className="absolute right-2 text-[9px] text-slate-500 font-bold">USDT</span>
                                </div>
                            </div>

                            <div className="space-y-1">
                                <label className="text-[11px] text-slate-400 font-medium">自动划转出金额</label>
                                <div className="relative flex items-center">
                                    <input 
                                        type="number" 
                                        value={settings.autoTransferAmount || 200}
                                        onChange={(e) => onChange('autoTransferAmount', parseFloat(e.target.value) || 0)}
                                        className="w-full py-1 px-2 text-xs bg-slate-950 border border-slate-800 rounded font-bold text-slate-200 focus:outline-none focus:border-cyan-600"
                                        placeholder="200"
                                    />
                                    <span className="absolute right-2 text-[9px] text-slate-500 font-bold">USDT</span>
                                </div>
                            </div>
                        </div>
                    )}
                </div>

                {/* 手动资金划转 */}
                <div className="bg-slate-900/30 p-3 rounded-lg border border-slate-800/80 space-y-2">
                    <span className="text-[11px] font-bold text-slate-400">⚡ 手动即时互转 (Instant Manual Transfer)</span>
                    
                    <div className="flex gap-2">
                        <div className="relative flex-1 flex items-center">
                            <input 
                                type="number" 
                                value={manualTransferAmount}
                                onChange={(e) => setManualTransferAmount(e.target.value)}
                                className="w-full py-1.5 px-2 text-xs bg-slate-950 border border-slate-800 rounded font-bold text-slate-100 placeholder-slate-600 focus:outline-none focus:border-cyan-600"
                                placeholder="划转金额"
                            />
                            <span className="absolute right-2 text-[10px] text-slate-500 font-bold">USDT</span>
                        </div>

                        <div className="flex gap-1.5">
                            <button
                                disabled={isTransferringManual}
                                onClick={() => handleManualTransfer('futures_to_spot')}
                                className="px-3 py-1.5 bg-cyan-950/40 hover:bg-cyan-900/60 text-cyan-400 text-xs font-bold rounded border border-cyan-800/50 transition-colors flex items-center gap-1 disabled:opacity-50"
                            >
                                {isTransferringManual ? <Loader2 size={12} className="animate-spin" /> : '合约 ➡️ 现货'}
                            </button>
                            <button
                                disabled={isTransferringManual}
                                onClick={() => handleManualTransfer('spot_to_futures')}
                                className="px-3 py-1.5 bg-emerald-950/40 hover:bg-emerald-900/60 text-emerald-400 text-xs font-bold rounded border border-emerald-800/50 transition-colors flex items-center gap-1 disabled:opacity-50"
                            >
                                {isTransferringManual ? <Loader2 size={12} className="animate-spin" /> : '现货 ➡️ 合约'}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* Verification Results Modal */}
            {validationResult && validationResult.show && (
                <div className="fixed inset-0 z-[10000] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-lg p-4 shadow-2xl relative animate-in fade-in zoom-in-95 duration-150">
                        <button 
                            onClick={() => setValidationResult(null)}
                            className="absolute top-2 right-2 p-1 hover:bg-slate-800 rounded text-slate-400 hover:text-white transition-colors"
                        >
                            <X size={16} />
                        </button>
                        
                        <div className="flex items-center gap-2 mb-3 pb-2 border-b border-slate-800">
                            {validationResult.success ? (
                                <ShieldCheck size={20} className="text-emerald-400" />
                            ) : (
                                <ShieldAlert size={20} className="text-red-400" />
                            )}
                            <h3 className="text-xs font-bold text-white">API 校验结果</h3>
                        </div>

                        <div className="bg-slate-950/50 p-3 rounded border border-slate-800 font-mono text-[11px] text-slate-300 whitespace-pre-line leading-relaxed break-words">
                            {validationResult.message}
                        </div>

                        {!validationResult.success && (
                            <OkxWhitelistIpAlert
                                variant="compact"
                                errorText={validationResult.message}
                                okxSeenIp={validationResult.okxSeenIp}
                                expectedEgressIp={validationResult.expectedEgressIp}
                            />
                        )}

                        {validationResult.success && validationResult.marginBalance !== undefined && (
                            <p className="mt-2 text-[9px] text-slate-500 text-center">
                                {validationResult.exchange === 'OKX'
                                    ? '已同步欧易账户余额与权益，可在顶栏帐户显示栏中查看'
                                    : '已同步币安保证金余额，可在帐户显示栏中查看'}
                            </p>
                        )}

                        <div className="mt-4 flex justify-end">
                            <button
                                onClick={() => setValidationResult(null)}
                                className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 text-[10px] font-bold rounded transition-colors"
                            >
                                确定
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};
