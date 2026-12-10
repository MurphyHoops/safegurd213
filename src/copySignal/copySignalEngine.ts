import { copySignalStore } from './copySignalStore';
import {
  ScoutAccountBalance,
  ScoutAccountConfig,
  ScoutLeadInfo,
  VirtualPositionSlot,
} from './copySignalTypes';

/**
 * 宿主系统适配器接口：请将现有主账号下单、价格缓存与防爆仓队列函数注入此处
 */
export interface MainAccountBridgeAdapter {
  /** 获取主账号某币种当前最新标记价格/市价 */
  getMarkPrice: (symbol: string) => number | undefined;
  /** 获取某币种 24H 成交额（USDT） */
  get24hVolumeUsdt: (symbol: string) => number | undefined;
  /** 获取主账号总可用保证金（USDT）与当前跟单已占保证金 */
  getMarginStatus: () => { totalMarginUsdt: number; usedCopyMarginUsdt: number };
  /** 获取主账号在交易所的实际持仓张数（用于平仓防溢出与外部平仓核销） */
  getMainAccountActualQty: (symbol: string, side: 'LONG' | 'SHORT', targetExchange?: 'BINANCE' | 'OKX') => number;
  /** 获取主账号持仓模式是否为双向持仓 */
  isMainAccountHedgeMode: () => Promise<boolean>;
  /** 按交易所 stepSize 向下取整张数并校验 minNotional */
  formatOrderQty: (symbol: string, rawQty: number, price: number) => number;
  /** 主账号执行真实开仓（仅 LIVE 模式或 OKX 模拟盘模式调用） */
  executeMainOpenOrder: (params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    qty: number;
    targetNotionalUsdt?: number;
    sourceTag: 'COPY_SIGNAL';
    targetExchange?: 'BINANCE' | 'OKX';
    orderType?: 'MARKET' | 'LIMIT';
    marginMode?: 'CROSS' | 'ISOLATED';
    positionMode?: 'HEDGE';
    tagId?: string;
  }) => Promise<{ filledQty: number; avgPrice: number; targetExchange?: 'BINANCE' | 'OKX' }>;
  /** 主账号执行真实只减仓平仓（仅 LIVE 模式或 OKX 模拟盘模式调用） */
  executeMainCloseOrder: (params: {
    symbol: string;
    side: 'LONG' | 'SHORT';
    qty: number;
    targetExchange?: 'BINANCE' | 'OKX';
    reduceOnly?: boolean;
    tagId?: string;
  }) => Promise<boolean>;
  /** 将深度亏损的虚拟槽位单向移交至现有防爆仓/动态补仓队列 */
  handoffToAntiLiquidationEngine: (slot: VirtualPositionSlot) => void;
}

interface CopyWalletPosition {
  symbol: string;
  positionSide: 'LONG' | 'SHORT';
  positionAmt: number;
  entryPrice: number;
  markPrice: number;
  unRealizedProfit: number;
  updateTime: number;
  source?: string;
}

class CopySignalEngine {
  private adapter: MainAccountBridgeAdapter | null = null;
  private isAdapterRegistered = false;
  private activeWatcherLocks: Set<string> = new Set();
  private pollTimers: Map<string, number> = new Map();
  private retryTimers: Map<string, number> = new Map();
  private rateLimitBackoffUntil: Map<string, number> = new Map();
  private pollingInFlight: Set<string> = new Set();
  private scoutPositionSnapshots: Map<string, Map<string, CopyWalletPosition>> = new Map();
  private monitorTimer: number | null = null;

  public registerAdapter(adapter: MainAccountBridgeAdapter): void {
    this.adapter = adapter;
    if (this.isAdapterRegistered) {
      return;
    }
    this.isAdapterRegistered = true;
    this.startRiskAndReconcileLoop();
    // 自动恢复已启用的侦察兵监听（幂等防重锁保护）
    const { scouts } = copySignalStore.getState();
    scouts.forEach((s) => {
      if (s.enabled && s.wsStatus !== 'CONNECTED' && s.wsStatus !== 'CONNECTING') {
        this.startScoutWatcher(s.id);
      }
    });
  }

  /**
   * 启动单路侦察兵：幂等防重锁 -> 后端代理查询跟单钱包与持仓模式 -> 建立冷启动快照 -> 每 3 秒增量轮询对比
   */
  public async startScoutWatcher(scoutId: string): Promise<void> {
    const scout = copySignalStore.getState().scouts.find((s) => s.id === scoutId);
    if (!scout) return;
    if (scout.exchange === 'BINANCE_LEAD') {
      if (!(scout.leadPortfolioId || '').trim()) return;
    } else if (!scout.apiKey || !scout.apiSecret) {
      return;
    }

    // 🔒 幂等防重锁：如果该 scoutId 已经在 CONNECTED 或 CONNECTING 状态中，或已有活跃轮询定时器，严禁重复执行冷启动快照！
    if (
      this.activeWatcherLocks.has(scoutId) ||
      this.pollTimers.has(scoutId) ||
      scout.wsStatus === 'CONNECTED' ||
      scout.wsStatus === 'CONNECTING'
    ) {
      return;
    }

    this.activeWatcherLocks.add(scoutId);
    copySignalStore.updateScoutPatch(scoutId, {
      enabled: true,
      wsStatus: 'CONNECTING',
      errorMsg: undefined,
    });

    try {
      // 1. 首次调用服务端代理 /api/binance/copy-positions 获取持仓模式与跟单钱包存量持仓
      const initResult = await this.fetchCopyWalletPositionsViaProxy(scout);

      if (this.adapter && typeof initResult.dualSidePosition === 'boolean') {
        const mainHedgeMode = await this.adapter.isMainAccountHedgeMode();
        if (initResult.dualSidePosition !== mainHedgeMode) {
          throw new Error(
            `持仓模式冲突：侦察兵为${initResult.dualSidePosition ? '双向' : '单向'}，主账号为${mainHedgeMode ? '双向' : '单向'}，请先在交易所统一`
          );
        }
      }

      // 2. 冷启动历史老仓位快照免疫：启动瞬间已有的老仓位只做基准记录，绝不触发新开单
      const existingPositions = initResult.positions;
      const snapshotMap = new Map<string, CopyWalletPosition>();
      const baselineKeys: string[] = [];

      for (const pos of existingPositions) {
        const key = `${pos.symbol}_${pos.positionSide}`;
        snapshotMap.set(key, pos);
        baselineKeys.push(`${scout.id}_${pos.symbol}_${pos.positionSide}`);
      }

      this.scoutPositionSnapshots.set(scoutId, snapshotMap);
      copySignalStore.setBaselineIgnoredKeys(scout.id, baselineKeys);

      const posSummary =
        existingPositions.length > 0
          ? ` [${existingPositions.map((p) => `${p.symbol} ${p.positionSide} (${p.positionAmt})`).join(', ')}]`
          : '';

      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol: 'SYSTEM',
        side: 'LONG',
        action: '冷启动快照完成',
        detail: `已登记 ${existingPositions.length} 个历史存量持仓为基准免疫状态${posSummary}，每 3 秒增量监控后续新开/平仓`,
        level: 'INFO',
      });

      copySignalStore.updateScoutPatch(scoutId, {
        enabled: true,
        wsStatus: 'CONNECTED',
        lastHeartbeat: Date.now(),
        errorMsg: initResult.warning,
        detectedPositions: existingPositions,
        ...(initResult.leadInfo ? { leadInfo: initResult.leadInfo } : {}),
        ...(initResult.okxProbeTrace ? { okxProbeTrace: initResult.okxProbeTrace } : {}),
        ...(initResult.accountBalance ? { accountBalance: initResult.accountBalance } : {}),
      });

      // 3. 启动每 3 秒一次的后端跟单钱包持仓增量对比轮询
      const timer = window.setInterval(() => {
        this.pollScoutPositionsDiff(scoutId).catch((err) => {
          console.warn(`[CopySignalEngine] 侦察兵 ${scoutId} 增量轮询异常:`, err);
        });
      }, 3000);
      this.pollTimers.set(scoutId, timer);
    } catch (err: any) {
      this.activeWatcherLocks.delete(scoutId);
      const errMsg = err?.message || '启动监听失败';
      const isRateLimit429 =
        errMsg.includes('429') ||
        errMsg.includes('50011') ||
        errMsg.toLowerCase().includes('too many requests') ||
        errMsg.includes('频控');

      if (isRateLimit429) {
        const retryMsg = '触发 HTTP 429 频控，5 秒后自动退避重连...';
        copySignalStore.updateScoutPatch(scoutId, {
          enabled: true,
          wsStatus: 'ERROR',
          errorMsg: retryMsg,
          ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
        });
        copySignalStore.appendLog({
          scoutName: scout.name,
          symbol: 'SYSTEM',
          side: 'LONG',
          action: '429自动退避重连',
          detail: retryMsg,
          level: 'WARN',
        });
        const existingRetry = this.retryTimers.get(scoutId);
        if (existingRetry) window.clearTimeout(existingRetry);
        const retryId = window.setTimeout(() => {
          this.retryTimers.delete(scoutId);
          const latest = copySignalStore.getState().scouts.find((s) => s.id === scoutId);
          if (latest && latest.enabled) {
            this.startScoutWatcher(scoutId);
          }
        }, 5000);
        this.retryTimers.set(scoutId, retryId);
        return;
      }

      const isAuthOrIpError =
        errMsg.includes('-2015') ||
        errMsg.includes('权限或 IP 受限') ||
        errMsg.includes('欧易 API 校验失败') ||
        errMsg.includes('缺少欧易') ||
        /\b50\d{3}\b/.test(errMsg) ||
        errMsg.includes('Passphrase');
      copySignalStore.updateScoutPatch(scoutId, {
        enabled: isAuthOrIpError ? false : undefined,
        wsStatus: 'ERROR',
        errorMsg: errMsg,
        ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
      });
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol: 'SYSTEM',
        side: 'LONG',
        action: '监听启动阻断',
        detail: errMsg,
        level: 'ERROR',
      });
    }
  }

  public stopScoutWatcher(scoutId: string, markDisabled = true): void {
    this.activeWatcherLocks.delete(scoutId);
    this.pollingInFlight.delete(scoutId);
    this.rateLimitBackoffUntil.delete(scoutId);
    const retryTimer = this.retryTimers.get(scoutId);
    if (retryTimer) {
      window.clearTimeout(retryTimer);
      this.retryTimers.delete(scoutId);
    }
    const timer = this.pollTimers.get(scoutId);
    if (timer) {
      window.clearInterval(timer);
      this.pollTimers.delete(scoutId);
    }
    this.scoutPositionSnapshots.delete(scoutId);
    copySignalStore.updateScoutPatch(
      scoutId,
      markDisabled
        ? { enabled: false, wsStatus: 'DISCONNECTED', errorMsg: undefined }
        : { wsStatus: 'DISCONNECTED' }
    );
  }

  /**
   * 每 3 秒通过 /api/binance/copy-positions 拉取跟单钱包持仓并做增量对比
   */
  private async pollScoutPositionsDiff(scoutId: string): Promise<void> {
    if (this.pollingInFlight.has(scoutId)) return;
    const backoffUntil = this.rateLimitBackoffUntil.get(scoutId) || 0;
    if (Date.now() < backoffUntil) return;

    const scout = copySignalStore.getState().scouts.find((s) => s.id === scoutId);
    if (!scout || !scout.enabled) {
      this.stopScoutWatcher(scoutId, false);
      return;
    }

    this.pollingInFlight.add(scoutId);
    try {
      const res = await this.fetchCopyWalletPositionsViaProxy(scout);
      this.rateLimitBackoffUntil.delete(scoutId);
      copySignalStore.updateScoutPatch(scoutId, {
        wsStatus: 'CONNECTED',
        lastHeartbeat: Date.now(),
        errorMsg: res.warning,
        detectedPositions: res.positions,
        ...(res.leadInfo ? { leadInfo: res.leadInfo } : {}),
        ...(res.okxProbeTrace ? { okxProbeTrace: res.okxProbeTrace } : {}),
        ...(res.accountBalance ? { accountBalance: res.accountBalance } : {}),
      });

      const prevMap = this.scoutPositionSnapshots.get(scoutId) || new Map<string, CopyWalletPosition>();
      const nextMap = new Map<string, CopyWalletPosition>();

      for (const pos of res.positions) {
        const key = `${pos.symbol}_${pos.positionSide}`;
        nextMap.set(key, pos);
      }

      // 1. 检测新增持仓或加仓 -> 触发 onScoutOpenSignal
      for (const [key, currPos] of nextMap.entries()) {
        const prevPos = prevMap.get(key);
        if (!prevPos) {
          // 全新开仓信号
          const syntheticOrderId = `COPY_OPEN_${currPos.symbol}_${currPos.positionSide}_${currPos.updateTime || Date.now()}`;
          await this.onScoutOpenSignal(
            scoutId,
            currPos.symbol,
            currPos.positionSide,
            currPos.entryPrice || currPos.markPrice,
            syntheticOrderId,
            currPos
          );
        } else if (currPos.positionAmt > prevPos.positionAmt * 1.001) {
          // 持仓张数显著增加（带单员加仓）
          const syntheticOrderId = `COPY_ADD_${currPos.symbol}_${currPos.positionSide}_${currPos.positionAmt}_${currPos.updateTime || Date.now()}`;
          await this.onScoutOpenSignal(
            scoutId,
            currPos.symbol,
            currPos.positionSide,
            currPos.entryPrice || currPos.markPrice,
            syntheticOrderId,
            currPos
          );
        }
      }

      // 2. 检测持仓归零或减仓 -> 触发 onScoutCloseSignal
      for (const [key, prevPos] of prevMap.entries()) {
        const currPos = nextMap.get(key);
        if (!currPos || currPos.positionAmt <= 0) {
          const closeRefPrice =
            this.adapter?.getMarkPrice(prevPos.symbol) || prevPos.markPrice || prevPos.entryPrice;
          await this.onScoutCloseSignal(
            scoutId,
            prevPos.symbol,
            prevPos.positionSide,
            closeRefPrice
          );
        }
      }

      // 更新最新快照基准
      this.scoutPositionSnapshots.set(scoutId, nextMap);
    } catch (err: any) {
      const errMsg = err?.message || '跟单钱包持仓轮询异常';
      const isRateLimit429 =
        errMsg.includes('429') ||
        errMsg.includes('50011') ||
        errMsg.toLowerCase().includes('too many requests') ||
        errMsg.includes('频控');

      if (isRateLimit429) {
        this.rateLimitBackoffUntil.set(scoutId, Date.now() + 5000);
        copySignalStore.updateScoutPatch(scoutId, {
          errorMsg: '触发 HTTP 429 频控，已自动延迟 5 秒后重试轮询...',
          ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
        });
      } else {
        copySignalStore.updateScoutPatch(scoutId, {
          errorMsg: errMsg,
          ...(Array.isArray(err?.okxProbeTrace) ? { okxProbeTrace: err.okxProbeTrace } : {}),
        });
      }
    } finally {
      this.pollingInFlight.delete(scoutId);
    }
  }

  private resolveTargetOrderParams(
    scout: ScoutAccountConfig,
    signalPos: CopyWalletPosition,
    currentPrice: number
  ): { blocked: boolean; reason?: string; targetNotionalUsdt: number; rawTargetQty: number } {
    const mode = scout.sizingMode || 'FIXED_NOTIONAL';
    const maxCap = Math.max(10, Number(scout.maxNotionalUsdt || 500));
    const minPolicy = scout.minNotionalPolicy || 'SKIP';

    if (mode === 'FIXED_NOTIONAL') {
      const fixedUsdt = Math.max(5, Number(scout.notionalUsdt || 100));
      return {
        blocked: false,
        targetNotionalUsdt: fixedUsdt,
        rawTargetQty: fixedUsdt / currentPrice,
      };
    }

    // 1:1 镜像 或 按比例缩放（基于标准化后的信号源真实币数）
    const ratio = mode === 'MIRROR_1_TO_1' ? 1.0 : Math.max(0.01, Number(scout.sizeRatio || 1.0));
    let targetQty = Math.abs(signalPos.positionAmt) * ratio;
    let targetUsdt = targetQty * currentPrice;

    // 安全护栏 1：单笔最大名义价值熔断封顶
    if (targetUsdt > maxCap) {
      targetUsdt = maxCap;
      targetQty = maxCap / currentPrice;
    }

    // 安全护栏 2：低于交易所最小起投额（统一按 6 USDT 基准兜底，具体步长由下单路由二次对齐）
    const minFloorUsdt = 6;
    if (targetUsdt < minFloorUsdt) {
      if (minPolicy === 'PAD_TO_MIN') {
        targetUsdt = Math.max(10, Number(scout.notionalUsdt || 10));
        targetQty = targetUsdt / currentPrice;
      } else {
        return {
          blocked: true,
          reason: `按${mode === 'MIRROR_1_TO_1' ? '1:1' : ratio + 'x比例'}折算名义价值仅 ${targetUsdt.toFixed(2)} USDT，低于最小起投门槛，已按策略跳过`,
          targetNotionalUsdt: targetUsdt,
          rawTargetQty: targetQty,
        };
      }
    }

    return {
      blocked: false,
      targetNotionalUsdt: targetUsdt,
      rawTargetQty: targetQty,
    };
  }

  /**
   * 侦察兵触发【开仓】信号处理链路
   */
  private async onScoutOpenSignal(
    scoutId: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    scoutAvgPrice: number,
    orderId: string,
    signalPos: CopyWalletPosition
  ): Promise<void> {
    const state = copySignalStore.getState();
    const scout = state.scouts.find((s) => s.id === scoutId);
    if (!scout || !scout.enabled || !this.adapter) return;

    const { globalConfig } = state;

    // 1. 黑名单与流动性过滤
    if (globalConfig.symbolBlacklist.includes(symbol.toUpperCase())) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '开仓已拦截',
        detail: '命中全局币种黑名单',
        level: 'WARN',
      });
      return;
    }

    const vol24h = this.adapter.get24hVolumeUsdt(symbol);
    if (vol24h !== undefined && vol24h < globalConfig.min24hVolumeUsdt) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '开仓已拦截',
        detail: `24H成交额(${(vol24h / 1e6).toFixed(1)}M)低于门槛`,
        level: 'WARN',
      });
      return;
    }

    // 2. 同侦察兵同币种防叠加校验（仅跟首单）
    if (scout.onlyFirstEntryPerSymbol) {
      const hasActiveSame = state.slots.some(
        (sl) =>
          sl.scoutId === scoutId &&
          sl.symbol === symbol &&
          sl.positionSide === side &&
          sl.status === 'ACTIVE'
      );
      if (hasActiveSame) {
        copySignalStore.appendLog({
          scoutName: scout.name,
          symbol,
          side,
          action: '重复加仓拦截',
          detail: '已开启「同币种仅跟首单」，跳过该带单员的后续加仓',
          level: 'INFO',
        });
        return;
      }
    }

    // 3. 全局总保证金安全垫检查
    const marginInfo = this.adapter.getMarginStatus();
    if (
      marginInfo.totalMarginUsdt > 0 &&
      (marginInfo.usedCopyMarginUsdt / marginInfo.totalMarginUsdt) * 100 >=
        globalConfig.maxTotalMarginPct
    ) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '资金上限拦截',
        detail: `跟单占用保证金已达 ${globalConfig.maxTotalMarginPct}% 全局上限`,
        level: 'WARN',
      });
      return;
    }

    // 4. 滑点熔断保护
    const currentPrice = this.adapter.getMarkPrice(symbol) || scoutAvgPrice;
    const slippagePct =
      scoutAvgPrice > 0 ? (Math.abs(currentPrice - scoutAvgPrice) / scoutAvgPrice) * 100 : 0;
    if (slippagePct > scout.maxSlippagePct) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '滑点熔断跳过',
        detail: `侦察兵价 ${scoutAvgPrice} vs 当前价 ${currentPrice}，滑点 ${slippagePct.toFixed(2)}% > ${scout.maxSlippagePct}%`,
        level: 'WARN',
      });
      return;
    }

    // 5. 三模式定仓计算引擎（固定名义价值 / 1:1 镜像 / 按比例缩放 + 封顶与低额护栏）
    if (!currentPrice || currentPrice <= 0) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '价格异常跳过',
        detail: `无法获取 ${symbol} 有效实时市价`,
        level: 'WARN',
      });
      return;
    }

    const sizingResult = this.resolveTargetOrderParams(scout, signalPos, currentPrice);
    if (sizingResult.blocked) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '定仓阈值跳过',
        detail: sizingResult.reason || '低于最小起投门槛，已按策略跳过',
        level: 'INFO',
      });
      return;
    }

    const explicitTargetExchange =
      scout.targetExchange === 'BINANCE' || scout.targetExchange === 'OKX'
        ? scout.targetExchange
        : undefined;

    const alignedQty = this.adapter.formatOrderQty(symbol, sizingResult.rawTargetQty, currentPrice);
    const exactQty =
      alignedQty > 0
        ? alignedQty
        : explicitTargetExchange === 'OKX'
        ? Number(sizingResult.rawTargetQty.toFixed(6))
        : 0;

    if (exactQty <= 0) {
      copySignalStore.appendLog({
        scoutName: scout.name,
        symbol,
        side,
        action: '精度/最小额不足',
        detail: `折算名义价值 ${sizingResult.targetNotionalUsdt.toFixed(2)}U 换算张数低于交易所最小限制`,
        level: 'ERROR',
      });
      return;
    }

    // 6. 分模式执行（模拟演练 vs 实盘下单）
    let finalQty = exactQty;
    let finalPrice = currentPrice;
    let resolvedSlotExchange: 'BINANCE' | 'OKX' | undefined = explicitTargetExchange;

    if (globalConfig.runMode === 'LIVE') {
      try {
        const res = await this.adapter.executeMainOpenOrder({
          symbol,
          side,
          qty: exactQty,
          targetNotionalUsdt: sizingResult.targetNotionalUsdt,
          sourceTag: 'COPY_SIGNAL',
          targetExchange: explicitTargetExchange,
        });
        finalQty = res.filledQty;
        finalPrice = res.avgPrice;
        if (res.targetExchange) {
          resolvedSlotExchange = res.targetExchange;
        }
      } catch (openErr: any) {
        copySignalStore.appendLog({
          scoutName: scout.name,
          symbol,
          side,
          action: '实盘映射开仓失败',
          detail: openErr?.message || '主账号开仓失败或被风控拦截，已取消建立虚拟槽位',
          level: 'ERROR',
        });
        return;
      }
    }

    const initialOwner =
      scout.exitStrategy === 'RESCUE_ONLY' ? 'RESCUE_TAKEOVER' : 'SCOUT_CONTROL';

    const newSlot: VirtualPositionSlot = {
      slotId: `SLOT_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      scoutId: scout.id,
      scoutName: scout.name,
      sourceOrderId: orderId,
      symbol,
      positionSide: side,
      entryPrice: finalPrice,
      exactQty: finalQty,
      initialNotionalUsdt: finalQty * finalPrice,
      controlOwner: initialOwner,
      status: 'ACTIVE',
      rescueAddCount: 0,
      openedAt: Date.now(),
      targetExchange: resolvedSlotExchange,
    };

    copySignalStore.addSlot(newSlot);

    if (initialOwner === 'RESCUE_TAKEOVER') {
      this.adapter.handoffToAntiLiquidationEngine(newSlot);
    }

    copySignalStore.appendLog({
      scoutName: scout.name,
      symbol,
      side,
      action: globalConfig.runMode === 'LIVE' ? '实盘映射开仓成功' : '模拟映射开仓成功',
      detail: `均价 ${finalPrice}，专属张数 ${finalQty}（约 ${(finalQty * finalPrice).toFixed(1)}U），滑点 ${slippagePct.toFixed(2)}%`,
      level: 'SUCCESS',
    });
  }

  /**
   * 侦察兵触发【平仓】信号处理链路（同币种精准张数平仓 + 防爆仓接管割肉拦截）
   */
  private async onScoutCloseSignal(
    scoutId: string,
    symbol: string,
    side: 'LONG' | 'SHORT',
    scoutClosePrice: number
  ): Promise<void> {
    const state = copySignalStore.getState();
    const scout = state.scouts.find((s) => s.id === scoutId);
    if (!scout || !this.adapter) return;

    // 仅查找归属于【当前侦察兵】的同币种同向活跃槽位，绝不碰其他侦察兵的同币种持仓
    const targetSlots = state.slots.filter(
      (sl) =>
        sl.scoutId === scoutId &&
        sl.symbol === symbol &&
        sl.positionSide === side &&
        sl.status === 'ACTIVE'
    );

    if (targetSlots.length === 0) return;

    for (const slot of targetSlots) {
      // 核心保护：一旦进入防爆仓单向接管，彻底屏蔽带单员后续割肉平仓信号
      if (slot.controlOwner === 'RESCUE_TAKEOVER') {
        copySignalStore.appendLog({
          scoutName: scout.name,
          symbol,
          side,
          action: '已拦截带单员平仓',
          detail: '该槽位已单向移交防爆仓接管，忽略带单员割肉信号，防止破坏补仓均价',
          level: 'WARN',
        });
        continue;
      }

      await this.closeSingleSlot(slot, 'CLOSED_BY_SCOUT', `跟随带单员平仓(参考价 ${scoutClosePrice})`);
    }
  }

  /**
   * 精准平掉单个虚拟槽位（双保险防溢出，绝不误平其他带单员的同币种仓位）
   */
  public async closeSingleSlot(
    slot: VirtualPositionSlot,
    closeStatus: 'CLOSED_BY_SCOUT' | 'CLOSED_BY_RESCUE' | 'CLOSED_MANUAL',
    reason: string
  ): Promise<void> {
    if (!this.adapter || slot.status !== 'ACTIVE') return;
    const { globalConfig, scouts } = copySignalStore.getState();
    const ownerScout = scouts.find((sc) => sc.id === slot.scoutId);
    const resolvedCloseExchange =
      slot.targetExchange ||
      (ownerScout?.targetExchange === 'BINANCE' || ownerScout?.targetExchange === 'OKX'
        ? ownerScout.targetExchange
        : undefined);

    if (globalConfig.runMode === 'LIVE') {
      const actualMainQty = this.adapter.getMainAccountActualQty(
        slot.symbol,
        slot.positionSide,
        resolvedCloseExchange
      );
      const safeCloseQty = this.adapter.formatOrderQty(
        slot.symbol,
        Math.min(slot.exactQty, actualMainQty),
        slot.entryPrice
      );

      if (safeCloseQty > 0) {
        await this.adapter.executeMainCloseOrder({
          symbol: slot.symbol,
          side: slot.positionSide,
          qty: safeCloseQty,
          targetExchange: resolvedCloseExchange,
        });
      }
    }

    copySignalStore.updateSlot(slot.slotId, {
      status: closeStatus,
      closedAt: Date.now(),
      closeReason: reason,
    });

    copySignalStore.appendLog({
      scoutName: slot.scoutName,
      symbol: slot.symbol,
      side: slot.positionSide,
      action: '独立槽位平仓完成',
      detail: `${reason} | 精准平仓张数: ${slot.exactQty}`,
      level: 'SUCCESS',
    });
  }

  /**
   * 后台定时循环（每 10 秒）：
   * 1. 检查 SCOUT_CONTROL 槽位是否触及亏损接管线 -> 单向移交防爆仓
   * 2. 检查主账号交易所实际持仓是否已被外部手动平光 -> 自动核销本地虚拟槽位
   */
  private startRiskAndReconcileLoop(): void {
    if (this.monitorTimer) window.clearInterval(this.monitorTimer);
    this.monitorTimer = window.setInterval(async () => {
      if (!this.adapter) return;
      const state = copySignalStore.getState();
      const { globalConfig, slots, scouts } = state;

      const activeSlots = slots.filter((s) => s.status === 'ACTIVE');
      if (activeSlots.length === 0) return;

      // 统计当前正在防爆仓接管中的独立币种数量
      const currentRescueSymbols = new Set(
        activeSlots
          .filter((s) => s.controlOwner === 'RESCUE_TAKEOVER')
          .map((s) => `${s.symbol}_${s.positionSide}`)
      );

      for (const slot of activeSlots) {
        // 1. 实盘模式下外部手动平仓自动核销
        if (globalConfig.runMode === 'LIVE') {
          const actualQty = this.adapter.getMainAccountActualQty(
            slot.symbol,
            slot.positionSide,
            slot.targetExchange
          );
          if (actualQty <= 0) {
            copySignalStore.updateSlot(slot.slotId, {
              status: 'CLOSED_EXTERNALLY',
              closedAt: Date.now(),
              closeReason: '主账号交易所实际持仓已归零（外部手动/一键清仓核销）',
            });
            continue;
          }
        }

        // 2. 非对称风控：检查是否触及亏损移交防爆仓线
        const scout = scouts.find((sc) => sc.id === slot.scoutId);
        if (!scout || slot.controlOwner !== 'SCOUT_CONTROL') continue;
        if (scout.exitStrategy !== 'ASYMMETRIC_RESCUE') continue;

        const currentPrice = this.adapter.getMarkPrice(slot.symbol);
        if (!currentPrice || slot.entryPrice <= 0) continue;

        // 严格禁止乘以 leverage，也禁止用 unrealizedPnl / initialMargin（因为保证金已除以杠杆）
        // 统一按【原始价格盈亏比例（%）】计算：
        const rawPricePnlPct =
          slot.positionSide === 'LONG'
            ? ((currentPrice - slot.entryPrice) / slot.entryPrice) * 100
            : ((slot.entryPrice - currentPrice) / slot.entryPrice) * 100;

        const rescueThresholdPct = -Math.abs(scout.rescueTriggerLossPct);
        const fullHardStopPct = -Math.abs(globalConfig.hardStopLossWhenFullPct);

        if (rawPricePnlPct <= rescueThresholdPct) {
          const symbolKey = `${slot.symbol}_${slot.positionSide}`;
          const canJoinExisting = currentRescueSymbols.has(symbolKey);
          const hasQuota = currentRescueSymbols.size < globalConfig.maxConcurrentRescues;

          if (canJoinExisting || hasQuota) {
            currentRescueSymbols.add(symbolKey);
            copySignalStore.updateSlot(slot.slotId, { controlOwner: 'RESCUE_TAKEOVER' });
            this.adapter.handoffToAntiLiquidationEngine({
              ...slot,
              controlOwner: 'RESCUE_TAKEOVER',
            });
            copySignalStore.appendLog({
              scoutName: slot.scoutName,
              symbol: slot.symbol,
              side: slot.positionSide,
              action: '单向移交防爆仓接管',
              detail: `原始币价浮亏 ${rawPricePnlPct.toFixed(2)}% 触及 ${rescueThresholdPct}%（不含杠杆），已锁定控制权并切断带单员割肉指令`,
              level: 'WARN',
            });
          } else if (rawPricePnlPct <= fullHardStopPct) {
            // 接管队列已满，触发全局硬止损保大盘
            await this.closeSingleSlot(
              slot,
              'CLOSED_BY_RESCUE',
              `防爆仓接管队列已满(${globalConfig.maxConcurrentRescues}个)，触发全局硬止损 ${rawPricePnlPct.toFixed(2)}%`
            );
          }
        }
      }
    }, 10_000);
  }

  // --- 服务端签名代理接口调用（支持币安API / 欧易OKX统一账户 / 币安公域带单员直读） ---
  private async fetchCopyWalletPositionsViaProxy(scout: ScoutAccountConfig): Promise<{
    dualSidePosition: boolean;
    userStatus: any;
    positions: CopyWalletPosition[];
    accountBalance: ScoutAccountBalance | null;
    okxProbeTrace?: string[];
    leadInfo?: ScoutLeadInfo;
    warning?: string;
  }> {
    const exchange = scout.exchange || 'BINANCE';
    const isOkx = exchange === 'OKX';
    const isBinanceLead = exchange === 'BINANCE_LEAD';
    const endpoint = isOkx
      ? '/api/okx/copy-positions'
      : isBinanceLead
      ? '/api/binance/lead-positions'
      : '/api/binance/copy-positions';
    const payload = isOkx
      ? {
          apiKey: scout.apiKey.trim(),
          apiSecret: scout.apiSecret.trim(),
          passphrase: (scout.passphrase || '').trim(),
        }
      : isBinanceLead
      ? {
          portfolioId: (scout.leadPortfolioId || '').trim(),
        }
      : {
          apiKey: scout.apiKey.trim(),
          apiSecret: scout.apiSecret.trim(),
        };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => null);
    const okxProbeTrace: string[] | undefined = Array.isArray(data?.okxProbeTrace)
      ? data.okxProbeTrace.map(String)
      : undefined;

    if (res.status === 429 || data?.code === '429' || data?.code === '50011') {
      const err: any = new Error(
        data?.error ||
          `HTTP 429: ${isOkx ? '欧易' : '币安'} 接口请求频控，自动退避重连中`
      );
      err.okxProbeTrace = okxProbeTrace;
      throw err;
    }

    if (!res.ok || !data || !data.success) {
      const rawErr = String(data?.error || '').trim();
      const safeErr =
        rawErr && !/^no message available$/i.test(rawErr)
          ? rawErr
          : `请求 ${isOkx ? '欧易' : isBinanceLead ? '币安公域带单' : '币安'} 代理失败 (HTTP ${res.status} · 阶段：拉取公开持仓)，请核对带单 ID 或公开持仓设置`;
      const err: any = new Error(safeErr);
      err.okxProbeTrace = okxProbeTrace;
      throw err;
    }

    const positions: CopyWalletPosition[] = Array.isArray(data.positions)
      ? data.positions
          .filter((item: any) => item && Math.abs(Number(item.positionAmt || 0)) > 0)
          .map((item: any) => ({
            symbol: String(item.symbol || '').toUpperCase(),
            positionSide: item.positionSide === 'SHORT' ? 'SHORT' : 'LONG',
            positionAmt: Math.abs(Number(item.positionAmt || 0)),
            entryPrice: Number(item.entryPrice || 0),
            markPrice: Number(item.markPrice || item.entryPrice || 0),
            unRealizedProfit: Number(item.unRealizedProfit || 0),
            updateTime: Number(item.updateTime || Date.now()),
            source: typeof item.source === 'string' ? item.source : undefined,
          }))
      : [];

    const rawBal = data.accountBalance;
    const accountBalance: ScoutAccountBalance | null =
      rawBal && typeof rawBal === 'object'
        ? {
            totalBalance: Number.isFinite(Number(rawBal.totalBalance)) ? Number(rawBal.totalBalance) : 0,
            availableMargin: Number.isFinite(Number(rawBal.availableMargin)) ? Number(rawBal.availableMargin) : 0,
            usedMargin: Number.isFinite(Number(rawBal.usedMargin)) ? Number(rawBal.usedMargin) : 0,
          }
        : null;

    const rawLead = data.leadInfo;
    const leadInfo: ScoutLeadInfo | undefined =
      rawLead && typeof rawLead === 'object' && rawLead.portfolioId
        ? {
            portfolioId: String(rawLead.portfolioId),
            nickname: typeof rawLead.nickname === 'string' ? rawLead.nickname : undefined,
            positionShow:
              typeof rawLead.positionShow === 'boolean' ? rawLead.positionShow : undefined,
          }
        : undefined;

    return {
      dualSidePosition: typeof data.dualSidePosition === 'boolean' ? data.dualSidePosition : true,
      userStatus: data.userStatus ?? null,
      positions,
      accountBalance,
      okxProbeTrace,
      leadInfo,
      warning: typeof data.warning === 'string' ? data.warning : undefined,
    };
  }
}

export const copySignalEngine = new CopySignalEngine();
