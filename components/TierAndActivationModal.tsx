import React, { useState, useEffect } from 'react';
import {
  X,
  Crown,
  ShieldCheck,
  ShieldAlert,
  Copy,
  Check,
  Mail,
  KeyRound,
  Sparkles,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  Lock,
} from 'lucide-react';

export type ScoutTier =
  | 'TRIAL'
  | 'BASIC'
  | 'INTERMEDIATE'
  | 'ADVANCED'
  | 'VIP'
  | 'INSTITUTION';

export interface ScoutTierSpec {
  tier: ScoutTier;
  name: string;
  priceUsdt: number;
  priceLabel: string;
  defaultDurationDays: number;
  maxSimScouts: number;
  maxLiveScouts: number;
  maxHiddenReadOnlyScouts: number;
  antiLiqIncluded: boolean;
}

export interface ScoutLicenseStatusData {
  tier: ScoutTier;
  tierName: string;
  maxSimScouts: number;
  maxLiveScouts: number;
  maxHiddenReadOnlyScouts: number;
  antiLiqIncluded: boolean;
  antiLiqAddon: boolean;
  antiLiqEnabled: boolean;
  expiresAt: number;
  machineId: string;
  activatedAt: number;
  licenseId?: string;
  isExpired: boolean;
  remainingMs: number;
  remainingDays: number;
  remainingHours: number;
  reminderLevel: 'NONE' | 'WARNING' | 'URGENT' | 'EXPIRED';
  reminderStage: 0 | 1 | 2 | 3;
  reminderMessage: string;
  tiers?: ScoutTierSpec[];
}

interface TierAndActivationModalProps {
  isOpen: boolean;
  onClose: () => void;
  licenseStatus: ScoutLicenseStatusData | null;
  onLicenseUpdated: (nextStatus: ScoutLicenseStatusData) => void;
  initialTier?: ScoutTier;
  initialAntiLiqAddon?: boolean;
}

const DEFAULT_TIERS: Array<
  ScoutTierSpec & {
    badge?: string;
    antiLiqText: string;
    addonPriceLabel?: string;
    highlight?: boolean;
  }
> = [
  {
    tier: 'TRIAL',
    name: '免费试用版',
    priceUsdt: 0,
    priceLabel: '0U / 7天',
    defaultDurationDays: 7,
    maxSimScouts: 8,
    maxLiveScouts: 0,
    maxHiddenReadOnlyScouts: 0,
    antiLiqIncluded: false,
    antiLiqText: '不含（仅模拟沙盒）',
  },
  {
    tier: 'BASIC',
    name: '普通版',
    priceUsdt: 29,
    priceLabel: '29U / 月',
    defaultDurationDays: 30,
    maxSimScouts: 8,
    maxLiveScouts: 2,
    maxHiddenReadOnlyScouts: 1,
    antiLiqIncluded: false,
    antiLiqText: '可单独加购 +19U 解锁',
    addonPriceLabel: '+19U/月',
  },
  {
    tier: 'INTERMEDIATE',
    name: '中级版',
    priceUsdt: 69,
    priceLabel: '69U / 月',
    defaultDurationDays: 30,
    maxSimScouts: 12,
    maxLiveScouts: 5,
    maxHiddenReadOnlyScouts: 3,
    antiLiqIncluded: false,
    antiLiqText: '可单独加购 +29U 解锁',
    addonPriceLabel: '+29U/月',
  },
  {
    tier: 'ADVANCED',
    name: '高级版',
    priceUsdt: 129,
    priceLabel: '129U / 月',
    defaultDurationDays: 30,
    maxSimScouts: 20,
    maxLiveScouts: 12,
    maxHiddenReadOnlyScouts: 8,
    antiLiqIncluded: true,
    badge: '主推 · 免费含防爆仓',
    antiLiqText: '免费含防爆仓联动',
    highlight: true,
  },
  {
    tier: 'VIP',
    name: '尊享版',
    priceUsdt: 299,
    priceLabel: '299U / 月',
    defaultDurationDays: 30,
    maxSimScouts: 40,
    maxLiveScouts: 30,
    maxHiddenReadOnlyScouts: 999,
    antiLiqIncluded: true,
    antiLiqText: '免费含防爆仓联动',
  },
  {
    tier: 'INSTITUTION',
    name: '机构版',
    priceUsdt: 699,
    priceLabel: '699U起',
    defaultDurationDays: 30,
    maxSimScouts: 999,
    maxLiveScouts: 999,
    maxHiddenReadOnlyScouts: 999,
    antiLiqIncluded: true,
    antiLiqText: '全量防爆仓 + 专属通道',
  },
];

const SUPPORT_EMAIL_DISPLAY = '官方授权客服邮箱（点击发送即自动直达）';

export const TierAndActivationModal: React.FC<TierAndActivationModalProps> = ({
  isOpen,
  onClose,
  licenseStatus,
  onLicenseUpdated,
  initialTier = 'ADVANCED',
  initialAntiLiqAddon = false,
}) => {
  const [targetTier, setTargetTier] = useState<ScoutTier>(initialTier === 'TRIAL' ? 'ADVANCED' : initialTier);
  const [durationLabel, setDurationLabel] = useState<'1个月' | '3个月' | '12个月'>('1个月');
  const [customerEmail, setCustomerEmail] = useState('');
  const [antiLiqAddon, setAntiLiqAddon] = useState(initialAntiLiqAddon);
  const [rebateExchange, setRebateExchange] = useState<'OKX' | 'BINANCE'>('OKX');
  const [rebateUid, setRebateUid] = useState('');

  const [copiedMachine, setCopiedMachine] = useState(false);
  const [copiedReqNo, setCopiedReqNo] = useState(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [emailResult, setEmailResult] = useState<{
    success: boolean;
    requestNo: string;
    message: string;
  } | null>(null);

  const [licenseCode, setLicenseCode] = useState('');
  const [activating, setActivating] = useState(false);
  const [activateFeedback, setActivateFeedback] = useState<{
    type: 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    if (isOpen) {
      const nextTier = initialTier && initialTier !== 'TRIAL' ? initialTier : 'ADVANCED';
      setTargetTier(nextTier);
      setAntiLiqAddon(Boolean(initialAntiLiqAddon));
      setActivateFeedback(null);
    }
  }, [isOpen, initialTier, initialAntiLiqAddon]);

  if (!isOpen) return null;

  const machineId = licenseStatus?.machineId || '正在读取本机机器码...';
  const selectedTierSpec = DEFAULT_TIERS.find((t) => t.tier === targetTier) || DEFAULT_TIERS[3];
  const isTierAutoAntiLiq = selectedTierSpec.antiLiqIncluded;

  const handleCopyText = (val: string, kind: 'machine' | 'req') => {
    navigator.clipboard?.writeText(val).catch(() => {});
    if (kind === 'machine') {
      setCopiedMachine(true);
      setTimeout(() => setCopiedMachine(false), 1600);
    } else {
      setCopiedReqNo(true);
      setTimeout(() => setCopiedReqNo(false), 1600);
    }
  };

  const handleSendEmailRequest = async () => {
    if (!customerEmail.trim()) {
      setEmailResult({
        success: false,
        requestNo: '',
        message: '请先填写您的联系邮箱，方便接收专属离线授权码',
      });
      return;
    }

    setSendingEmail(true);
    setEmailResult(null);
    try {
      const resp = await fetch('/api/scout/license/request-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customerEmail: customerEmail.trim(),
          targetTier: `${targetTier}`,
          durationLabel,
          antiLiqAddon: isTierAutoAntiLiq ? false : antiLiqAddon,
          rebateExchange,
          rebateUid: rebateUid.trim(),
        }),
      });
      const data = await resp.json().catch(() => null);
      if (data && data.success) {
        setEmailResult({
          success: true,
          requestNo: data.requestNo || '',
          message: `申请邮件已发出！请妥善保存本次申请单号 ${data.requestNo}，客服核对后将把离线授权码发送至 ${customerEmail.trim()}。`,
        });
      } else {
        setEmailResult({
          success: false,
          requestNo: data?.requestNo || '',
          message: data?.error || `发送失败 (HTTP ${resp.status})`,
        });
      }
    } catch (err: any) {
      setEmailResult({
        success: false,
        requestNo: '',
        message: err?.message || '网络请求异常，请检查本地服务状态',
      });
    } finally {
      setSendingEmail(false);
    }
  };

  const handleActivateLicense = async () => {
    const trimmed = licenseCode.trim();
    if (!trimmed) {
      setActivateFeedback({
        type: 'error',
        message: '请先粘贴客服回复的离线授权码（例如 S5.xxxx.xxxx）',
      });
      return;
    }

    setActivating(true);
    setActivateFeedback(null);
    try {
      const resp = await fetch('/api/scout/license/activate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseCode: trimmed }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || !data?.success || !data?.status) {
        setActivateFeedback({
          type: 'error',
          message: data?.error || `授权码校验失败 (HTTP ${resp.status})`,
        });
        return;
      }

      onLicenseUpdated(data.status);
      const stackedHint =
        typeof data.stackedDaysAdded === 'number' && data.stackedDaysAdded > 0
          ? `（已自动累加原有效期剩余 ${data.stackedDaysAdded} 天）`
          : '';
      setActivateFeedback({
        type: 'success',
        message: `激活成功！已即时切换为【${data.status.tierName}】，当前剩余 ${data.status.remainingDays} 天${stackedHint}，无需重启软件！`,
      });
      setLicenseCode('');
    } catch (err: any) {
      setActivateFeedback({
        type: 'error',
        message: err?.message || '激活请求异常，请重试',
      });
    } finally {
      setActivating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[10030] bg-slate-950/88 backdrop-blur-md flex items-center justify-center p-4 animate-in fade-in duration-150">
      <div className="w-full max-w-6xl max-h-[92vh] bg-slate-900 border border-slate-700/80 rounded-2xl shadow-2xl flex flex-col overflow-hidden">
        {/* Header */}
        <div className="px-5 py-4 bg-slate-950/85 border-b border-slate-800 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/15 border border-amber-500/30 flex items-center justify-center text-amber-400">
              <Crown size={20} />
            </div>
            <div>
              <h2 className="text-base font-black text-white tracking-tight flex items-center gap-2">
                侦察兵六级版本权益对比 & 离线授权激活中心
                {licenseStatus && (
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
                    当前：{licenseStatus.tierName} · 剩余 {licenseStatus.remainingDays} 天
                  </span>
                )}
              </h2>
              <p className="text-xs text-slate-400 mt-0.5">
                本机 Ed25519 离线验签持久化，有效期内提前续费自动累加剩余天数
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-lg bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white transition-colors"
            title="关闭弹窗"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-5 custom-scrollbar">
          {/* Safety Commitment Banner */}
          <div className="px-4 py-3 rounded-xl bg-emerald-950/40 border border-emerald-500/35 flex items-start gap-3">
            <ShieldCheck size={18} className="text-emerald-400 shrink-0 mt-0.5" />
            <div className="text-xs text-emerald-100 leading-relaxed">
              <strong className="text-emerald-300">实盘资金安全承诺：</strong>
              版本授权到期后，系统仅暂停新增侦察兵跟单开仓；
              <span className="underline decoration-emerald-400/60 font-semibold">
                所有已经开启的实盘存量仓位，仍将持续受主系统防爆仓对冲与止盈止损引擎 7×24 全天候保护，绝不撤防！
              </span>
            </div>
          </div>

          {/* 6-Tier Comparison Table */}
          <div>
            <div className="flex items-center justify-between mb-2.5">
              <h3 className="text-xs font-black uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <Sparkles size={14} className="text-indigo-400" />
                六级版本梯度对比（点击任意付费档位可直接选中申请）
              </h3>
              <span className="text-[11px] text-slate-500">
                普通版/中级版支持单独加购防爆仓联动；高级版及以上免费全含
              </span>
            </div>

            <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/60">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-800 bg-slate-950 text-slate-400">
                    <th className="py-2.5 px-3 font-bold">版本档位</th>
                    <th className="py-2.5 px-3 font-bold">参考费用</th>
                    <th className="py-2.5 px-3 font-bold">模拟侦察兵槽位</th>
                    <th className="py-2.5 px-3 font-bold">实盘侦察兵槽位</th>
                    <th className="py-2.5 px-3 font-bold">隐藏持仓小号只读数</th>
                    <th className="py-2.5 px-3 font-bold">防爆仓引擎联动规则</th>
                    <th className="py-2.5 px-3 font-bold text-right">操作</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {DEFAULT_TIERS.map((item) => {
                    const isCurrent = licenseStatus?.tier === item.tier;
                    const isSelected = targetTier === item.tier;
                    return (
                      <tr
                        key={item.tier}
                        onClick={() => {
                          if (item.tier !== 'TRIAL') setTargetTier(item.tier);
                        }}
                        className={`transition-colors ${
                          item.tier !== 'TRIAL' ? 'cursor-pointer' : ''
                        } ${
                          isSelected
                            ? 'bg-indigo-950/45'
                            : item.highlight
                              ? 'bg-indigo-950/20 hover:bg-indigo-950/35'
                              : 'hover:bg-slate-900/70'
                        }`}
                      >
                        <td className="py-2.5 px-3">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-white">{item.name}</span>
                            {item.badge && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-500/40 font-bold">
                                {item.badge}
                              </span>
                            )}
                            {isCurrent && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-bold">
                                当前版本
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 font-mono font-bold text-amber-300">
                          {item.priceLabel}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-slate-200">
                          {item.maxSimScouts >= 999 ? '不限 (999)' : `${item.maxSimScouts} 路`}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-cyan-300 font-bold">
                          {item.maxLiveScouts === 0
                            ? '0 路（仅模拟）'
                            : item.maxLiveScouts >= 999
                              ? '不限 (999)'
                              : `${item.maxLiveScouts} 路`}
                        </td>
                        <td className="py-2.5 px-3 font-mono text-slate-300">
                          {item.maxHiddenReadOnlyScouts === 0
                            ? '0 路'
                            : item.maxHiddenReadOnlyScouts >= 999
                              ? '不限 (999)'
                              : `${item.maxHiddenReadOnlyScouts} 路`}
                        </td>
                        <td className="py-2.5 px-3">
                          {item.antiLiqIncluded ? (
                            <span className="inline-flex items-center gap-1 text-emerald-300 font-semibold">
                              <ShieldCheck size={13} /> {item.antiLiqText}
                            </span>
                          ) : item.tier === 'TRIAL' ? (
                            <span className="text-slate-500">{item.antiLiqText}</span>
                          ) : (
                            <span className="inline-flex items-center gap-1 text-amber-300">
                              <Lock size={12} /> {item.antiLiqText}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-right">
                          {item.tier === 'TRIAL' ? (
                            <span className="text-[11px] text-slate-500">默认开通</span>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setTargetTier(item.tier);
                              }}
                              className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-all ${
                                isSelected
                                  ? 'bg-indigo-600 text-white'
                                  : 'bg-slate-800 hover:bg-slate-700 text-slate-300'
                              }`}
                            >
                              {isSelected ? '已选中' : '选择此档位'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Two-Column Activation Area */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Left: Email Request Form */}
            <div className="rounded-xl bg-slate-950/80 border border-slate-800 p-4 space-y-3">
              <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
                <div className="flex items-center gap-2">
                  <Mail size={16} className="text-cyan-400" />
                  <h3 className="text-sm font-bold text-white">第一步：提交邮箱申请 / 续费单</h3>
                </div>
                <span className="text-[10px] text-slate-500">自动绑定本机机器码</span>
              </div>

              {/* Machine ID Read-only */}
              <div className="p-2.5 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-between gap-2">
                <div>
                  <div className="text-[10px] text-slate-400">本机电脑机器码（唯一硬件指纹）</div>
                  <div className="text-sm font-mono font-black text-cyan-300 tracking-wider mt-0.5">
                    {machineId}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => handleCopyText(machineId, 'machine')}
                  className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-slate-200 flex items-center gap-1 border border-slate-700"
                >
                  {copiedMachine ? (
                    <>
                      <Check size={13} className="text-emerald-400" /> 已复制
                    </>
                  ) : (
                    <>
                      <Copy size={13} /> 复制机器码
                    </>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">
                    客户联系邮箱 <span className="text-rose-400">*</span>
                  </label>
                  <input
                    type="email"
                    value={customerEmail}
                    onChange={(e) => setCustomerEmail(e.target.value)}
                    placeholder="用于接收客服回复的授权码"
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                  />
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">客服收件邮箱（系统带出）</label>
                  <input
                    type="text"
                    readOnly
                    value={SUPPORT_EMAIL_DISPLAY}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900/60 border border-slate-800 text-slate-400 cursor-not-allowed"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">目标版本档位</label>
                  <select
                    value={targetTier}
                    onChange={(e) => setTargetTier(e.target.value as ScoutTier)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="BASIC">普通版 (29U/月 · 2实盘)</option>
                    <option value="INTERMEDIATE">中级版 (69U/月 · 5实盘)</option>
                    <option value="ADVANCED">高级版 (129U/月 · 12实盘 · 主推含防爆仓)</option>
                    <option value="VIP">尊享版 (299U/月 · 30实盘 · 含防爆仓)</option>
                    <option value="INSTITUTION">机构版 (699U起 · 不限槽位)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-400 mb-1">购买/续费时长</label>
                  <select
                    value={durationLabel}
                    onChange={(e) => setDurationLabel(e.target.value as any)}
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white focus:outline-none focus:border-cyan-500"
                  >
                    <option value="1个月">1 个月（提前续费自动累加）</option>
                    <option value="3个月">3 个月（季度续费）</option>
                    <option value="12个月">12 个月（年度方案）</option>
                  </select>
                </div>
              </div>

              {/* Anti-liq Addon Toggle */}
              <div className="p-2.5 rounded-xl bg-slate-900/90 border border-slate-800 flex items-center justify-between gap-3 text-xs">
                <div>
                  <div className="font-bold text-slate-200 flex items-center gap-1.5">
                    单独加购防爆仓保护联动
                    {selectedTierSpec.addonPriceLabel && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
                        {selectedTierSpec.addonPriceLabel}
                      </span>
                    )}
                  </div>
                  <div className="text-[11px] text-slate-500 mt-0.5">
                    {isTierAutoAntiLiq
                      ? '当前所选档位已免费包含防爆仓，无需额外加购'
                      : '普通版/中级版默认不含防爆仓，勾选可申请单独加购解锁'}
                  </div>
                </div>
                <input
                  type="checkbox"
                  disabled={isTierAutoAntiLiq}
                  checked={isTierAutoAntiLiq ? true : antiLiqAddon}
                  onChange={(e) => setAntiLiqAddon(e.target.checked)}
                  className="w-4 h-4 rounded border-slate-600 bg-slate-950 text-emerald-500 disabled:opacity-50"
                />
              </div>

              {/* Optional Rebate UID */}
              <div className="grid grid-cols-3 gap-2 text-xs">
                <div>
                  <label className="block text-slate-400 mb-1">返佣交易所（选填）</label>
                  <select
                    value={rebateExchange}
                    onChange={(e) => setRebateExchange(e.target.value as 'OKX' | 'BINANCE')}
                    className="w-full px-2.5 py-2 rounded-lg bg-slate-900 border border-slate-700 text-slate-200 focus:outline-none focus:border-cyan-500"
                  >
                    <option value="OKX">欧易 OKX</option>
                    <option value="BINANCE">币安 Binance</option>
                  </select>
                </div>
                <div className="col-span-2">
                  <label className="block text-slate-400 mb-1">
                    交易所返佣 UID（选填 · 享折扣/免费续期）
                  </label>
                  <input
                    type="text"
                    value={rebateUid}
                    onChange={(e) => setRebateUid(e.target.value)}
                    placeholder="填写通过下方专属链接注册的交易所 UID"
                    className="w-full px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-white placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                  />
                </div>
              </div>

              <button
                type="button"
                onClick={handleSendEmailRequest}
                disabled={sendingEmail}
                className="w-full py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 disabled:opacity-60 text-xs font-black text-white flex items-center justify-center gap-2 transition-all shadow-lg shadow-cyan-950/50"
              >
                {sendingEmail ? (
                  <>
                    <Loader2 size={14} className="animate-spin" /> 正在生成申请单号并发送邮件...
                  </>
                ) : (
                  <>
                    <Mail size={14} /> 一键发送申请邮件
                  </>
                )}
              </button>

              {emailResult && (
                <div
                  className={`p-3 rounded-xl border text-xs space-y-1.5 ${
                    emailResult.success
                      ? 'bg-emerald-950/40 border-emerald-500/40 text-emerald-200'
                      : 'bg-rose-950/40 border-rose-500/40 text-rose-200'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    {emailResult.success ? (
                      <CheckCircle2 size={15} className="text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <AlertTriangle size={15} className="text-rose-400 shrink-0 mt-0.5" />
                    )}
                    <div className="leading-relaxed">{emailResult.message}</div>
                  </div>
                  {emailResult.requestNo && (
                    <div className="flex items-center justify-between bg-slate-950/70 px-2.5 py-1.5 rounded-lg border border-slate-800">
                      <span className="font-mono font-bold text-amber-300">
                        申请单号：{emailResult.requestNo}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleCopyText(emailResult.requestNo, 'req')}
                        className="text-[11px] text-slate-300 hover:text-white flex items-center gap-1"
                      >
                        {copiedReqNo ? (
                          <>
                            <Check size={12} className="text-emerald-400" /> 已复制
                          </>
                        ) : (
                          <>
                            <Copy size={12} /> 复制单号
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Right: Offline License Code Activation + Guide */}
            <div className="rounded-xl bg-slate-950/80 border border-slate-800 p-4 flex flex-col justify-between gap-4">
              <div className="space-y-3">
                <div className="flex items-center justify-between border-b border-slate-800 pb-2.5">
                  <div className="flex items-center gap-2">
                    <KeyRound size={16} className="text-emerald-400" />
                    <h3 className="text-sm font-bold text-white">第二步：粘贴离线授权码即时激活</h3>
                  </div>
                  <span className="text-[10px] text-emerald-400 font-mono">Ed25519 离线公钥验签</span>
                </div>

                <div>
                  <label className="block text-xs text-slate-400 mb-1.5">
                    粘贴客服邮件回复的专属授权码（形如 <code className="text-cyan-300">S5.xxx.xxx</code>）
                  </label>
                  <textarea
                    rows={5}
                    value={licenseCode}
                    onChange={(e) => setLicenseCode(e.target.value)}
                    placeholder="请完整粘贴客服回复的授权码字符串..."
                    className="w-full p-3 rounded-xl bg-slate-900 border border-slate-700 text-xs font-mono text-emerald-200 placeholder:text-slate-600 focus:outline-none focus:border-emerald-500 resize-none"
                  />
                </div>

                <button
                  type="button"
                  onClick={handleActivateLicense}
                  disabled={activating}
                  className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-xs font-black text-white flex items-center justify-center gap-2 transition-all shadow-lg shadow-emerald-950/50"
                >
                  {activating ? (
                    <>
                      <Loader2 size={14} className="animate-spin" /> 正在本机离线验签...
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={14} /> 立即验证激活（无需重启生效）
                    </>
                  )}
                </button>

                {activateFeedback && (
                  <div
                    className={`p-3 rounded-xl border text-xs flex items-start gap-2 ${
                      activateFeedback.type === 'success'
                        ? 'bg-emerald-950/45 border-emerald-500/45 text-emerald-200'
                        : 'bg-rose-950/45 border-rose-500/45 text-rose-200'
                    }`}
                  >
                    {activateFeedback.type === 'success' ? (
                      <CheckCircle2 size={15} className="text-emerald-400 shrink-0 mt-0.5" />
                    ) : (
                      <ShieldAlert size={15} className="text-rose-400 shrink-0 mt-0.5" />
                    )}
                    <span className="leading-relaxed">{activateFeedback.message}</span>
                  </div>
                )}
              </div>

              {/* Beginner Steps */}
              <div className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 space-y-2 text-xs">
                <div className="font-bold text-slate-200">新手 3 步开通指南：</div>
                <ol className="list-decimal list-inside space-y-1 text-slate-400 leading-relaxed">
                  <li>在左侧确认目标档位与您的联系邮箱，点击「一键发送申请邮件」获取申请单号。</li>
                  <li>按客服回复完成确认后，您的邮箱将收到一串与本机硬件绑定的离线授权码。</li>
                  <li>将授权码粘贴到上方文本框点击「立即验证激活」，权限与槽位立即解锁；到期前续费自动累加剩余天数。</li>
                </ol>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default TierAndActivationModal;
