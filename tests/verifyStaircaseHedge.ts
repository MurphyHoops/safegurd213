import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  AMPLITUDE_STEP_TABLE,
  STAIRCASE_PREVIEW_STORAGE_KEY,
  clearStaircaseBrowserCache,
  createClearedRuntimeState,
  createPendingDirectionState,
  evaluate1hAmplitude,
  evaluatePriceTick,
} from '../services/staircaseHedge/strategyEngine';
import { JsonStateStore } from '../services/staircaseHedge/stateStore';
import { HedgeStrategyRunner } from '../services/staircaseHedge/runner';
import { StaircaseSimBridge, STAIRCASE_SIM_STATE_STORAGE_KEY, SEVEN_NODE_LEG_B_PREFIX } from '../services/staircaseHedge/simBridge';
import { StaircaseLiveManager } from '../services/staircaseHedge/liveAdapter';
import {
  DEFAULT_STAIRCASE_CONFIG,
  DEFAULT_STAIRCASE_LOOP_CONFIG,
  buildNodeThresholdsFromStartPct,
  calcTotalLegALossU,
  canAutoReopen,
  createInitialSevenNodeState,
  decideStaircaseAction,
  evaluatePullbackHedgeClose,
  getLegBTriggerLossPct,
  runStaircaseTick,
  stepStaircaseCycle,
} from '../services/staircaseHedge/sevenNodeCycle';
import {
  DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
  buildSevenNodeParamsFromTier,
  calcAvg1HKlineAmplitude,
  normalizeFourTierVolatilityConfig,
  resolveActiveVolatilityThresholds,
  resolveVolatilityTier,
  toStaircaseVolatilitySettings,
  type StaircaseVolatilitySettings,
} from '../services/staircaseHedge/fourTierVolatility';
import {
  applyUnwindToState,
  evaluateHedgeUnwindAndRestore,
  markBaseAsAntiLiqHedge,
} from '../services/staircaseHedge/hedgeUnwindRestore';
import { checkHedgingRules } from '../services/rules/hedging_rules';
import { checkRescueRules } from '../services/rules/rescue_rules';
import { checkAutoReopenRules } from '../services/rules/reopen_rules';
import { classifyAndBuildLifecycles } from '../services/tradeLogClassifier';
import { DEFAULT_SETTINGS } from '../config/defaultSettings';
import { PositionSide, type AppSettings, type Position } from '../types';

function createMockLocalStorage(initial: Record<string, string>) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    getItem(k: string) {
      return map.has(k) ? map.get(k)! : null;
    },
    setItem(k: string, v: string) {
      map.set(k, String(v));
    },
    removeItem(k: string) {
      map.delete(k);
    },
    clear() {
      map.clear();
    },
    snapshot() {
      return Object.fromEntries(map.entries());
    },
  };
}

async function runStaircaseHedgeVerification() {
  console.log('🧪 ========== 开始执行 StaircaseHedge 边界与清理回归测试 ==========');

  // ------------------------------------------------------------------
  // 1. buildAdoptedMainSnapshot 加权均价聚合 & 1A / 1B / 1C 分支验证
  // ------------------------------------------------------------------
  console.log('\n[测试 1] 加权均价聚合与 1A/1B/1C 防重复开仓验证...');
  const basePending = createPendingDirectionState({
    symbol: 'BTCUSDT',
    slotTotalAmountU: 400,
    maxRounds: 2,
    now: 1000,
  });

  // 1A-i: 多笔同向快照加权均价聚合（忽略反向与无效项）
  const r1aMulti = evaluatePriceTick(basePending, {
    markPrice: 108,
    now: 2000,
    klines1h: [{ high: 102, low: 100 }], // 2% -> 2档
    detectedPositions: {
      longCoins: ['BTCUSDT'],
      longAmountU: 530,
      positions: [
        { direction: 'LONG', entryPrice: 100, qty: 2 }, // 200U
        { direction: 'LONG', entryPrice: 110, qty: 3 }, // 330U -> weighted avg = 530/5 = 106
        { direction: 'SHORT', entryPrice: 999, qty: 10 }, // 反向应忽略
        { direction: 'LONG', entryPrice: 0, qty: 5 }, // 无效价格应忽略
        { direction: 'LONG', entryPrice: 105, qty: 0, amountU: 0 }, // 无效数量应忽略
      ],
    },
  });
  assert.equal(r1aMulti.intents.length, 0, '1A 多笔快照接管不得发出 OPEN_MAIN');
  assert.equal(r1aMulti.nextState.stage, 'RUNNING');
  assert.equal(r1aMulti.nextState.currentDirection, 'LONG');
  assert.ok(r1aMulti.events.includes('AUTO_DETECTED_DIRECTION:LONG'));
  assert.ok(r1aMulti.events.includes('ADOPTED_EXISTING_MAIN:LONG'));
  assert.equal(r1aMulti.nextState.mainPosition?.adoptedFromExisting, true);
  assert.equal(r1aMulti.nextState.mainPosition?.legs.length, 2);
  assert.equal(r1aMulti.nextState.mainPosition?.totalQty, 5);
  assert.equal(r1aMulti.nextState.mainPosition?.totalAmountU, 530);
  assert.ok(Math.abs((r1aMulti.nextState.mainPosition?.avgEntryPrice ?? 0) - 106) < 1e-8);
  // 浮盈峰值按无杠杆真实价格变动计算：(108 - 106) / 106 * 100 ≈ 1.8868%
  assert.ok(Math.abs((r1aMulti.nextState.mainPosition?.peakProfitPct ?? 0) - ((108 - 106) / 106) * 100) < 1e-3);
  assert.equal(r1aMulti.nextState.mainPosition?.peakPrice, 108);

  // 1A-ii: mainSnapshot 优先级高于 positions 数组
  const r1aPriority = evaluatePriceTick(basePending, {
    markPrice: 98,
    now: 2500,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: {
      longCoins: ['BTCUSDT'],
      longAmountU: 150,
      mainSnapshot: { direction: 'LONG', entryPrice: 100, amountU: 150, peakProfitPct: 3.5, peakPrice: 103.5 },
      positions: [{ direction: 'LONG', entryPrice: 999, qty: 100 }],
    },
  });
  assert.equal(r1aPriority.intents.length, 0);
  assert.equal(r1aPriority.nextState.mainPosition?.avgEntryPrice, 100);
  assert.equal(r1aPriority.nextState.mainPosition?.totalAmountU, 150);
  assert.equal(r1aPriority.nextState.mainPosition?.peakProfitPct, 3.5);
  assert.equal(r1aPriority.nextState.mainPosition?.peakPrice, 103.5);

  // 1B: 有同向敞口但缺完整入场快照 -> 保持 WAIT_DIRECTION 并留痕原因，连续多 tick 均不发 OPEN_MAIN
  const r1bFirst = evaluatePriceTick(basePending, {
    markPrice: 99,
    now: 3000,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: { shortCoins: ['ETHUSDT'], shortAmountU: 200 },
  });
  assert.equal(r1bFirst.intents.length, 0, '1B 缺快照不得发出 OPEN_MAIN');
  assert.equal(r1bFirst.nextState.stage, 'WAIT_DIRECTION');
  assert.ok(r1bFirst.events.includes('AUTO_DETECTED_DIRECTION:SHORT'));
  assert.ok(r1bFirst.events.includes('WAIT_EXISTING_SNAPSHOT:SHORT'));
  assert.ok(typeof r1bFirst.nextState.lastError === 'string' && r1bFirst.nextState.lastError.includes('SHORT'));

  const r1bSecond = evaluatePriceTick(r1bFirst.nextState, {
    markPrice: 98,
    now: 3500,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: { shortCoins: ['ETHUSDT'], shortAmountU: 200 },
  });
  assert.equal(r1bSecond.intents.length, 0, '1B 连续 tick 仍不得发出 OPEN_MAIN');
  assert.equal(r1bSecond.nextState.stage, 'WAIT_DIRECTION');

  // 1C: 显式允许无快照新开局时才生成第 1 阶 OPEN_MAIN
  const r1c = evaluatePriceTick(basePending, {
    markPrice: 100,
    now: 4000,
    klines1h: [{ high: 101, low: 100 }],
    detectedPositions: { longCoins: ['BTCUSDT'], longAmountU: 0, allowOpenWhenNoSnapshot: true },
  });
  assert.equal(r1c.intents.length, 1);
  assert.equal(r1c.intents[0].action, 'OPEN_MAIN');
  assert.equal(r1c.intents[0].direction, 'LONG');
  assert.equal(r1c.intents[0].amountU, 100);
  assert.equal(r1c.nextState.stage, 'RUNNING');
  assert.equal(r1c.nextState.pendingIntents.length, 1);
  assert.ok(r1c.events.includes('OPEN_MAIN_LEG1:LONG'));
  console.log('✅ 测试 1 通过：加权均价聚合、mainSnapshot 优先级、1A/1B/1C 分支全部符合预期');

  // ------------------------------------------------------------------
  // 2. evaluate1hAmplitude 四种状态 & runner.ts 异常降级留痕
  // ------------------------------------------------------------------
  console.log('\n[测试 2] evaluate1hAmplitude 四态及 runner.ts K 线异常降级验证...');
  // LIVE (lookback=2 应仅取最后 2 根: 2% 和 4% -> 均值 3% -> 3档)
  const ampLive = evaluate1hAmplitude(
    [
      { high: 110, low: 100 }, // 10% 被 lookback=2 排除
      { high: 102, low: 100 }, // 2%
      { high: 104, low: 100 }, // 4%
    ],
    2
  );
  assert.equal(ampLive.status, 'LIVE');
  assert.equal(ampLive.degraded, false);
  assert.equal(ampLive.validCount, 2);
  assert.equal(ampLive.avg1hAmplitudePct, 3);
  assert.equal(ampLive.activeStep.step, 3);
  assert.equal(ampLive.notice, null);

  // DEGRADED_EMPTY
  const ampEmptyArr = evaluate1hAmplitude([]);
  assert.equal(ampEmptyArr.status, 'DEGRADED_EMPTY');
  assert.equal(ampEmptyArr.degraded, true);
  assert.equal(ampEmptyArr.activeStep.step, AMPLITUDE_STEP_TABLE[0].step);
  assert.ok(ampEmptyArr.notice?.includes('为空'));
  const ampUndefined = evaluate1hAmplitude(undefined);
  assert.equal(ampUndefined.status, 'DEGRADED_EMPTY');
  assert.equal(ampUndefined.degraded, true);

  // DEGRADED_INVALID
  const ampInvalid = evaluate1hAmplitude([
    { high: 0, low: 0 },
    { high: 95, low: 100 },
    { high: Number.NaN, low: 10 },
  ]);
  assert.equal(ampInvalid.status, 'DEGRADED_INVALID');
  assert.equal(ampInvalid.degraded, true);
  assert.equal(ampInvalid.validCount, 0);
  assert.ok(ampInvalid.notice?.includes('无有效数据'));

  // DEGRADED_FETCH_ERROR
  const ampFetchErr = evaluate1hAmplitude([{ high: 105, low: 100 }], 12, 'ECONNRESET 503');
  assert.equal(ampFetchErr.status, 'DEGRADED_FETCH_ERROR');
  assert.equal(ampFetchErr.degraded, true);
  assert.equal(ampFetchErr.activeStep.step, AMPLITUDE_STEP_TABLE[0].step);
  assert.ok(ampFetchErr.notice?.includes('ECONNRESET 503'));
  console.log('✅ 测试 2 通过：LIVE / DEGRADED_EMPTY / DEGRADED_INVALID / DEGRADED_FETCH_ERROR 全部准确');

  // ------------------------------------------------------------------
  // 3. runner.ts 捕获 getKlines1h 异常降级 + resetAndClear() / clearAll()
  // ------------------------------------------------------------------
  console.log('\n[测试 3] runner.ts 异常降级留痕与磁盘状态安全清理验证...');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'staircase-verify-'));
  try {
    const unrelatedTxt = path.join(tmpDir, 'keep_me.txt');
    const unrelatedJson = path.join(tmpDir, 'positions.json');
    await fs.writeFile(unrelatedTxt, 'untouched', 'utf-8');
    await fs.writeFile(unrelatedJson, '{"keep":true}', 'utf-8');

    const store = new JsonStateStore(tmpDir);
    let capturedError: unknown = null;
    let placeOrderCalled = false;

    const runner = new HedgeStrategyRunner({
      symbol: 'ETHUSDT',
      store,
      onError: (err) => {
        capturedError = err;
      },
      adapter: {
        getMarkPrice: async () => 2000,
        getKlines1h: async () => {
          throw new Error('kline network timeout');
        },
        getSymbolPrecision: async () => ({ qtyStep: 0.001, minQty: 0.001 }),
        getDetectedPositions: async () => ({
          longCoins: ['ETHUSDT'],
          longAmountU: 200,
          positions: [{ direction: 'LONG', entryPrice: 2040, amountU: 200 }],
        }),
        placeOrder: async () => {
          placeOrderCalled = true;
          throw new Error('should not place order');
        },
      },
    });

    await runner.init({ slotTotalAmountU: 400, maxRounds: 2, enabled: true });
    const step = await runner.stepOnce(5000);

    assert.ok(capturedError instanceof Error && capturedError.message.includes('kline network timeout'));
    assert.equal(placeOrderCalled, false, '接管已有仓位时不得下单');
    assert.equal(step.reports.length, 0);
    assert.equal(step.state.amplitudeStatus, 'DEGRADED_FETCH_ERROR');
    assert.equal(step.state.amplitudeDegraded, true);
    assert.ok(step.state.amplitudeNotice?.includes('kline network timeout'));
    assert.ok(step.events.includes('AMPLITUDE_DEGRADED:DEGRADED_FETCH_ERROR'));
    assert.ok(step.events.includes('ADOPTED_EXISTING_MAIN:LONG'));
    assert.equal(step.state.mainPosition?.adoptedFromExisting, true);

    // 另存其他币种文件，验证 resetAndClear() 只删 ETHUSDT
    await store.save(createClearedRuntimeState('SOLUSDT', 10));
    await store.save(createClearedRuntimeState('BNBUSDT', 10));

    await runner.resetAndClear();
    assert.equal(runner.getState(), null);
    assert.equal(await store.load('ETHUSDT'), null);
    assert.ok(await store.load('SOLUSDT'), 'resetAndClear 不得误删其他币种');
    assert.ok(await store.load('BNBUSDT'), 'resetAndClear 不得误删其他币种');

    // 验证 clearAll() 只删 hedge_state_*.json，绝不误删无关文件
    const removed = await store.clearAll();
    assert.deepEqual(removed.sort(), ['BNBUSDT', 'SOLUSDT']);
    assert.equal(await fs.readFile(unrelatedTxt, 'utf-8'), 'untouched');
    assert.equal(await fs.readFile(unrelatedJson, 'utf-8'), '{"keep":true}');
    console.log('✅ 测试 3 通过：runner 异常降级、resetAndClear() 与 clearAll() 均严格隔离无误删');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------
  // 4. clearStaircaseBrowserCache() 仅清理本模块前缀键
  // ------------------------------------------------------------------
  console.log('\n[测试 4] clearStaircaseBrowserCache() 浏览器缓存精准清理验证...');
  const hadWindow = 'window' in globalThis;
  const prevWindow = (globalThis as { window?: unknown }).window;
  const mockStorage = createMockLocalStorage({
    [STAIRCASE_PREVIEW_STORAGE_KEY]: '{"slot":400}',
    staircase_hedge_tmp_BTCUSDT: '{"round":1}',
    trading_settings: '{"safe":true}',
    positions_cache: '[{"symbol":"BTC"}]',
    my_staircase_note: 'keep-this-key',
  });
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  try {
    clearStaircaseBrowserCache();
    const after = mockStorage.snapshot();
    assert.equal(after[STAIRCASE_PREVIEW_STORAGE_KEY], undefined);
    assert.equal(after.staircase_hedge_tmp_BTCUSDT, undefined);
    assert.equal(after.trading_settings, '{"safe":true}');
    assert.equal(after.positions_cache, '[{"symbol":"BTC"}]');
    assert.equal(after.my_staircase_note, 'keep-this-key');
    console.log('✅ 测试 4 通过：仅移除阶梯防爆专属缓存键，其余键 100% 保留');
  } finally {
    if (hadWindow) {
      Object.defineProperty(globalThis, 'window', {
        value: prevWindow,
        configurable: true,
        writable: true,
      });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }

  // ------------------------------------------------------------------
  // 5. 互斥停用模块 2 防爆对冲 & 模块 3 旧救赎交接验证
  // ------------------------------------------------------------------
  console.log('\n[测试 5] 互斥停用模块 2 通用对冲与 rescue_rules 交接验证...');
  const option3Settings: AppSettings = {
    ...DEFAULT_SETTINGS,
    hedging: {
      ...DEFAULT_SETTINGS.hedging,
      enabled: true,
      triggerLossEnabled: true,
      triggerLossPercent: 1.0,
      minPosition: 10,
    },
    stopLoss: {
      ...DEFAULT_SETTINGS.stopLoss,
      hedgeProfitClear: false,
      callbackProfitClear: false,
      amputationEnabled: false,
      staircaseAntiLiqEnabled: true,
      staircaseMaxRounds: 2,
    },
  };
  const sampleLossPos: Position = {
    symbol: 'BTCUSDT',
    side: PositionSide.LONG,
    amount: 1,
    initialAmount: 1,
    entryPrice: 100,
    markPrice: 95,
    liquidationPrice: 50,
    unrealizedPnL: -5,
    unrealizedPnLPercentage: -5,
    entryId: 'MAIN_1',
    entryTime: 1000,
    leverage: 20,
    isHedged: false,
  };
  let legacyHedgeCalled = false;
  assert.equal(
    checkHedgingRules(sampleLossPos, option3Settings, () => {
      legacyHedgeCalled = true;
    }),
    false,
    '开启 Option 3 时模块 2 必须停用'
  );
  assert.equal(legacyHedgeCalled, false);

  let legacyRescueCalled = false;
  assert.equal(
    checkRescueRules(
      sampleLossPos,
      [sampleLossPos],
      option3Settings,
      () => { legacyRescueCalled = true; },
      () => { legacyRescueCalled = true; },
      () => { legacyRescueCalled = true; },
      () => { legacyRescueCalled = true; }
    ),
    false,
    '开启 Option 3 时旧 rescue_rules 方案 2/3/4 必须交接跳过'
  );
  assert.equal(legacyRescueCalled, false);

  // 关闭 Option 3 时，模块 2 恢复原有触发行为（防回归）
  const legacySettings: AppSettings = {
    ...option3Settings,
    stopLoss: { ...option3Settings.stopLoss, staircaseAntiLiqEnabled: false, callbackProfitClear: true },
  };
  let normalHedgeCalled = false;
  assert.equal(
    checkHedgingRules(sampleLossPos, legacySettings, () => {
      normalHedgeCalled = true;
    }),
    true,
    '关闭 Option 3 时模块 2 必须保持原有行为'
  );
  assert.equal(normalHedgeCalled, true);
  console.log('✅ 测试 5 通过：模块 2 / rescue_rules 互斥交接与防回归均通过');

  // ------------------------------------------------------------------
  // 6. StaircaseSimBridge 缓存隔离与 resetAll() 清理验证
  // ------------------------------------------------------------------
  console.log('\n[测试 6] StaircaseSimBridge 模拟盘接管与 resetAll() 缓存隔离验证...');
  const bridge = new StaircaseSimBridge({
    getKlines1h: () => [{ high: 101, low: 100 }],
    persistToStorage: false,
  });
  const initSimPos: Position[] = [
    {
      symbol: 'BTCUSDT',
      side: PositionSide.LONG,
      amount: 1,
      initialAmount: 1,
      entryPrice: 100,
      markPrice: 100,
      liquidationPrice: 50,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'SIM_MAIN_1',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
    },
  ];
  const noopActions = {
    openHedge: () => true,
    closeHedge: () => true,
    closeMain: () => true,
    closePair: () => true,
    addMainLeg: () => null,
    reverseOpenMain: () => null,
  };
  const adopted6 = bridge.stepSymbol({
    symbol: 'BTCUSDT',
    sameSymbolPositions: initSimPos,
    markPrice: 100,
    slotTotalAmountU: 100,
    enabled: true,
    now: 1000,
    actions: noopActions,
  });
  assert.ok(adopted6?.events.includes('ADOPTED_SEVEN_NODE_A:LONG'));
  assert.equal(adopted6?.state.sevenNodeState?.currentNode, 0);
  assert.equal(adopted6?.state.sevenNodeState?.legA.tag, 'NORMAL');

  const prevWin2 = (globalThis as { window?: unknown }).window;
  const hadWin2 = 'window' in globalThis;
  const mockSt2 = createMockLocalStorage({
    [STAIRCASE_SIM_STATE_STORAGE_KEY]: '{"BTCUSDT":{}}',
    keep_unrelated: 'yes',
  });
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockSt2 },
    configurable: true,
    writable: true,
  });
  try {
    bridge.resetAll();
    assert.equal(bridge.getSymbolState('BTCUSDT'), null);
    assert.equal(mockSt2.getItem(STAIRCASE_SIM_STATE_STORAGE_KEY), null);
    assert.equal(mockSt2.getItem('keep_unrelated'), 'yes');
  } finally {
    if (hadWin2) Object.defineProperty(globalThis, 'window', { value: prevWin2, configurable: true, writable: true });
    else delete (globalThis as { window?: unknown }).window;
  }
  console.log('✅ 测试 6 通过：模拟盘 7 节点接管与 resetAll() 精准清理正常');

  // ------------------------------------------------------------------
  // 7. StaircaseLiveManager 实盘适配层初始化与隔离清理验证
  // ------------------------------------------------------------------
  console.log('\n[测试 7] StaircaseLiveManager 实盘适配层基础验证...');
  const liveTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'staircase-live-'));
  try {
    const liveMgr = new StaircaseLiveManager({
      baseDir: liveTmp,
      client: {
        fetchMarkPrice: async () => 100,
        fetchKlines1h: async () => [],
        fetchSymbolPrecision: async () => ({ qtyStep: 0.001, minQty: 0.001 }),
        fetchDetectedPositions: async () => ({ longCoins: ['BTCUSDT'], longAmountU: 100, positions: [{ direction: 'LONG', entryPrice: 100, amountU: 100 }] }),
        submitOrder: async () => { throw new Error('must not submit during adopt'); },
      },
    });
    const runner = await liveMgr.ensureRunner({ symbol: 'BTCUSDT', slotTotalAmountU: 400, maxRounds: 2, enabled: true });
    const liveStep = await runner.stepOnce(9000);
    assert.equal(liveStep.state.amplitudeStatus, 'DEGRADED_EMPTY');
    assert.equal(liveStep.state.mainPosition?.adoptedFromExisting, true);
    assert.deepEqual(liveMgr.getStatus().activeSymbols, ['BTCUSDT']);
    await liveMgr.resetAll();
    assert.deepEqual(liveMgr.getStatus().activeSymbols, []);
    console.log('✅ 测试 7 通过：liveAdapter / StaircaseLiveManager 初始化、接管、空 K 线降级与清理正常');
  } finally {
    await fs.rm(liveTmp, { recursive: true, force: true });
  }

  // ------------------------------------------------------------------
  // 8. 4A 防越界接管正常盈利主仓 & 4B 阶梯比例（1/4 起递进）对冲金额验证
  // ------------------------------------------------------------------
  console.log('\n[测试 8] 4A 禁止越界平既有盈利主仓 & 4B 阶梯比例(1/4->4/4)验证...');
  const adopt100 = createPendingDirectionState({
    symbol: 'TOWNSUSDT',
    slotTotalAmountU: 100,
    maxRounds: 2,
    now: 1000,
  });
  const adoptedStep = evaluatePriceTick(adopt100, {
    markPrice: 100,
    now: 1100,
    klines1h: [{ high: 101, low: 100 }], // 1% -> 1档(触发-1% / 止盈+2% / 回调0.5%)
    detectedPositions: {
      longCoins: ['TOWNSUSDT'],
      longAmountU: 100,
      positions: [{ direction: 'LONG', entryPrice: 100, amountU: 100 }],
    },
  });
  assert.equal(adoptedStep.nextState.mainPosition?.adoptedFromExisting, true);
  assert.equal(adoptedStep.nextState.completedRounds, 0);

  // 8A: 未对冲的既有盈利主仓冲至 +4% 后回撤至 +2.5%，4A 不得越界平仓
  const winPeak = evaluatePriceTick(adoptedStep.nextState, {
    markPrice: 104,
    now: 1200,
    klines1h: [{ high: 101, low: 100 }],
  });
  assert.equal(winPeak.intents.length, 0);
  const winPullback = evaluatePriceTick(winPeak.nextState, {
    markPrice: 102.5,
    now: 1300,
    klines1h: [{ high: 101, low: 100 }],
  });
  assert.equal(winPullback.intents.length, 0, '4A 不得越界接管平掉未对冲/未换仓的既有正常盈利主仓');
  assert.ok(winPullback.events.includes('HOLD_MAIN'));
  assert.equal(winPullback.nextState.completedRounds, 0);

  // 8B: 同一既有主仓若曾触发过对冲（hedgeTriggeredAtLossPct 已留痕），仍可由 4A 回调止盈出局
  const hedgedHistoryState = {
    ...winPeak.nextState,
    mainPosition: {
      ...winPeak.nextState.mainPosition!,
      hedgeTriggeredAtLossPct: 1.2,
    },
  };
  const winExitAfterHedge = evaluatePriceTick(hedgedHistoryState, {
    markPrice: 102.5,
    now: 1350,
    klines1h: [{ high: 101, low: 100 }],
  });
  assert.equal(winExitAfterHedge.intents.length, 1);
  assert.equal(winExitAfterHedge.intents[0].action, 'CLOSE_MAIN');
  assert.ok(winExitAfterHedge.events.includes('MAIN_TP_PULLBACK_EXIT'));

  // 8C: 4B 阶梯比例（1/4 -> 2/4 -> 3/4 -> 4/4）递进验证（100U 槽位 -> 25/50/75/100）
  const expectedAmounts = [25, 50, 75, 100];
  for (let legCount = 1; legCount <= 4; legCount++) {
    const legs = Array.from({ length: legCount }, (_, i) => ({
      legIndex: i + 1,
      entryPrice: 100,
      qty: 0.25,
      amountU: 25,
      openedAt: 1000 + i,
    }));
    const stateN = {
      ...adoptedStep.nextState,
      mainPosition: {
        ...adoptedStep.nextState.mainPosition!,
        legs,
        totalQty: legCount * 0.25,
        totalAmountU: legCount * 25,
        avgEntryPrice: 100,
      },
    };
    const dropPrice = 100 - (legCount + 0.2); // 超过 activeStep.triggerLossPct * legCount
    const resN = evaluatePriceTick(stateN, {
      markPrice: dropPrice,
      now: 2000 + legCount,
      klines1h: [{ high: 101, low: 100 }],
    });
    assert.equal(resN.intents.length, 1);
    assert.equal(resN.intents[0].action, 'OPEN_HEDGE');
    assert.equal(resN.intents[0].amountU, expectedAmounts[legCount - 1], `第 ${legCount} 阶对冲金额应为 ${expectedAmounts[legCount - 1]}U`);
    assert.ok(resN.intents[0].reason.includes(`第 ${legCount}/4 阶`));
  }

  console.log('✅ 测试 8A-8C 通过：strategyEngine 4A 防越界接管与 4B 阶梯比例对冲均通过');

  // ------------------------------------------------------------------
  // 9. 解套清退还原（hedgeUnwindRestore 独立函数校验）
  // ------------------------------------------------------------------
  console.log('\n[测试 9] 解套清退还原独立函数 feeBufferU 与 qtyStep 精度校验...');
  const base9 = {
    initialQty: 0.1,
    currentQty: 0.3,
    avgEntryPrice: 100,
    originalPnlU: 0.2,
    addedBasePnlU: 0.1,
    positionTag: 'ANTI_LIQ_HEDGE' as const,
  };
  const hedge9 = { active: true, hedgeQty: 0.1, hedgeLossU: 0.26 };
  const dPass = evaluateHedgeUnwindAndRestore({ base: base9, hedge: hedge9, qtyStep: 0.01 });
  assert.equal(dPass.action, 'UNWIND_HEDGE_AND_ADDED_BASE_TO_NORMAL');
  assert.equal(dPass.addedBaseCloseQty, 0.2);
  const dBuffered = evaluateHedgeUnwindAndRestore({ base: base9, hedge: hedge9, feeBufferU: 0.1 });
  assert.equal(dBuffered.action, 'HOLD');
  const applied = applyUnwindToState(base9, hedge9, dPass);
  assert.equal(applied.nextBase.positionTag, 'NORMAL');
  assert.equal(markBaseAsAntiLiqHedge(applied.nextBase).positionTag, 'ANTI_LIQ_HEDGE');
  console.log('✅ 测试 9 通过：hedgeUnwindRestore 精度与缓冲保护校验通过');

  // ------------------------------------------------------------------
  // 10. 8 节点独立原 A / 原 B 子账本模型全覆盖测试 + 模拟盘闭环验证
  // ------------------------------------------------------------------
  console.log('\n[测试 10] 8 节点顺序触发、急跌跳节点、防双倍负债、A+B vs H分流还原、9.6%后闭环与多空对称验证...');

  // 10A: 做多 1~8 节点顺序推进 + 防双倍负债 + 加权均价校验（默认 2% 步长 / 1.8x -> 2/3.6/4/5.6/6/7.6/8/9.6%）
  let sL = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const longPrices = [98, 96.4, 96, 94.4, 94, 92.4, 92, 90.4];
  const expectedA = [75, 75, 50, 50, 25, 25, 0, 0];
  const expectedB = [0, 25, 25, 50, 50, 75, 75, 100];
  const expectedH = [25, 25, 50, 50, 75, 75, 100, 100];
  for (let i = 0; i < 8; i++) {
    const r = runStaircaseTick(sL, longPrices[i], DEFAULT_STAIRCASE_CONFIG);
    sL = r.nextState;
    assert.equal(sL.currentNode, i + 1, `节点 ${i + 1} 编号应正确`);
    assert.equal(sL.legA.amountU, expectedA[i], `节点 ${i + 1} 原A金额应为 ${expectedA[i]}`);
    assert.equal(sL.legB.amountU, expectedB[i], `节点 ${i + 1} 原B金额应为 ${expectedB[i]}`);
    assert.equal(sL.hedge.amountU, expectedH[i], `节点 ${i + 1} 对冲金额应为 ${expectedH[i]}`);
    assert.equal(sL.legA.tag, 'ANTI_LIQ_HEDGE');
  }
  assert.equal(sL.phase, 'FULL_B_9_6_LOOP', '第8节点补满最后25%原B后应进入 FULL_B_9_6_LOOP');
  // 核验防双倍负债：4轮砍仓 0.5 + 1.0 + 1.5 + 2.0 = 5U，debtAmountU = 5U，totalLegALossU 必须严格为 5U 而非 10U！
  assert.ok(Math.abs(sL.legA.realizedCutLossU - 5) < 1e-6, `累计砍仓实亏应为 5U，实际 ${sL.legA.realizedCutLossU}`);
  assert.ok(Math.abs(sL.legA.debtAmountU - 5) < 1e-6, `负债镜像应为 5U`);
  assert.ok(Math.abs(calcTotalLegALossU(sL.legA) - 5) < 1e-6, `防双倍负债：总亏损必须仅计一次 (5U)`);
  // 核验原 B 加权均价：25@96.4 + 25@94.4 + 25@92.4 + 25@90.4
  const expectedBQty = 25 / 96.4 + 25 / 94.4 + 25 / 92.4 + 25 / 90.4;
  const expectedBAvg = 100 / expectedBQty;
  assert.ok(Math.abs(sL.legB.avgEntryPrice - expectedBAvg) < 1e-6, '原B加权均价必须精确');

  // 10B: 急跌跳节点补齐（100 直接跳至 95 / -5%，必须依次触发节点 1 -> 2 -> 3 不漏节点）
  const jumpInit = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const jumpRes = runStaircaseTick(jumpInit, 95, DEFAULT_STAIRCASE_CONFIG);
  assert.deepEqual(jumpRes.decisions.map((d) => d.nodeTriggered), [1, 2, 3]);
  assert.equal(jumpRes.nextState.currentNode, 3);
  assert.equal(jumpRes.nextState.legA.amountU, 50);
  assert.equal(jumpRes.nextState.legB.amountU, 25);
  assert.equal(jumpRes.nextState.hedge.amountU, 50);

  // 10C-1: A + B > H（节点 3：A=50+B=25=75 > H=50）-> 回到原 A 开仓价 100 时平掉对冲并恢复普通仓位
  const r3Restore = runStaircaseTick(jumpRes.nextState, 100);
  assert.equal(r3Restore.decisions[0].action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(r3Restore.nextState.currentNode, 0);
  assert.equal(r3Restore.nextState.legA.amountU, 100);
  assert.equal(r3Restore.nextState.legB.amountU, 0);
  assert.equal(r3Restore.nextState.hedge.amountU, 0);
  assert.equal(r3Restore.nextState.legA.tag, 'NORMAL');
  assert.equal(r3Restore.nextState.legA.realizedCutLossU, 0);
  assert.equal(r3Restore.nextState.legA.debtAmountU, 0);

  // 10C-2: A + B <= H（节点 5：A=25+B=50=75 <= H=75）-> 对冲盈亏达到 0% 保本线时立即平对冲并恢复普通仓位
  let s5 = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const p of [98, 96.4, 96, 94.4, 94]) s5 = runStaircaseTick(s5, p).nextState;
  assert.equal(s5.currentNode, 5);
  assert.equal(s5.legA.amountU + s5.legB.amountU, 75);
  assert.equal(s5.hedge.amountU, 75);
  const s5StillInProfit = runStaircaseTick(s5, s5.hedge.avgEntryPrice - 0.5);
  assert.equal(s5StillInProfit.decisions[0].action, 'HOLD', '对冲仍盈利时未到0%保本线不得平对冲');
  const r5Breakeven = runStaircaseTick(s5, s5.hedge.avgEntryPrice + 0.05);
  assert.equal(r5Breakeven.decisions[0].action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(r5Breakeven.nextState.currentNode, 0);
  assert.equal(r5Breakeven.nextState.legA.amountU, 100);
  assert.equal(r5Breakeven.nextState.legB.amountU, 0);
  assert.equal(r5Breakeven.nextState.hedge.amountU, 0);
  assert.equal(r5Breakeven.nextState.legA.tag, 'NORMAL');

  // 10D: 9.6% 分支 B 反转（节点 8：A=0, B=100, H=100）：
  // 10D-1 回到原 A 开仓价 -> 清 100U 对冲、原 B 晋升为 NORMAL 原 A 且清零旧负债
  const r8Restore = runStaircaseTick(sL, 100);
  assert.equal(r8Restore.decisions[0].action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(r8Restore.nextState.currentNode, 0);
  assert.equal(r8Restore.nextState.phase, 'PROMOTED_B_AS_A');
  assert.equal(r8Restore.nextState.legA.amountU, 100);
  assert.equal(r8Restore.nextState.legA.tag, 'NORMAL');
  assert.equal(r8Restore.nextState.legA.realizedCutLossU, 0);
  assert.equal(r8Restore.nextState.legA.debtAmountU, 0);
  assert.equal(r8Restore.nextState.legB.amountU, 0);
  assert.equal(r8Restore.nextState.hedge.amountU, 0);
  // 10D-2 9.6% 之后回调至对冲 0% 保本线（A+B <= H）-> 平对冲并晋升原 B
  const r8Breakeven = runStaircaseTick(sL, sL.hedge.avgEntryPrice + 0.05);
  assert.equal(r8Breakeven.decisions[0].action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(r8Breakeven.nextState.phase, 'PROMOTED_B_AS_A');
  assert.equal(r8Breakeven.nextState.legA.amountU, 100);
  assert.equal(r8Breakeven.nextState.hedge.amountU, 0);

  // 10E: 9.6% 分支 A 顺势延续：需同时满足 对冲仓位盈利值% >= 6% 且 对冲仓位回调值% >= 2% -> 全平对冲+原B并重建 100U 原 A
  const s8SmallPeak = runStaircaseTick(sL, sL.hedge.avgEntryPrice * 0.96); // 仅 4% < 6%
  assert.equal(runStaircaseTick(s8SmallPeak.nextState, sL.hedge.avgEntryPrice * 0.985).decisions[0].action, 'HOLD', '对冲盈利未达 6% 目标时即使回调 >= 2% 也不得清仓');
  const s8Peak = runStaircaseTick(sL, 85); // 对冲盈利约 10.46% >= 6%
  assert.equal(s8Peak.decisions[0].action, 'HOLD');
  const s8SmallPull = runStaircaseTick(s8Peak.nextState, 86.2); // 差值约 1.26% < 2%，必须继续持有
  assert.equal(s8SmallPull.decisions[0].action, 'HOLD', '差值仅约1.26个百分点不得提前触发2%回调');
  const s8Clear = runStaircaseTick(s8Peak.nextState, 87.5); // 差值约 2.63% >= 2%，且峰值已达 >= 6%
  assert.equal(s8Clear.decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');
  assert.equal(s8Clear.nextState.currentNode, 0);
  assert.equal(s8Clear.nextState.legA.amountU, 100);
  assert.equal(s8Clear.nextState.legA.entryPrice, 87.5);
  assert.equal(s8Clear.nextState.legA.debtAmountU, 0);
  assert.equal(s8Clear.nextState.legA.realizedCutLossU, 0);
  assert.equal(s8Clear.nextState.legA.tag, 'NORMAL');
  assert.equal(s8Clear.nextState.hedge.amountU, 0);

  // 10E-2: 精确验证 10% - 8% = 2% 差值算法口径
  const diff2Cfg = { ...DEFAULT_STAIRCASE_CONFIG, hedgeProfitTargetRatio: 0.06, hedgeDrawdownRatioForFullClear: 0.02 };
  const sDiffPeak = runStaircaseTick(sL, sL.hedge.avgEntryPrice * 0.90, diff2Cfg); // 对冲峰值收益率 = 10% >= 6%
  assert.equal(runStaircaseTick(sDiffPeak.nextState, sL.hedge.avgEntryPrice * 0.915, diff2Cfg).decisions[0].action, 'HOLD', '10%-8.5%=1.5% < 2% 不得触发');
  assert.equal(runStaircaseTick(sDiffPeak.nextState, sL.hedge.avgEntryPrice * 0.9201, diff2Cfg).decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT', '10%-7.99%=2.01% >= 2% 且峰值10%>=6% 必须触发');

  // 10F: 做空（SHORT）完全对称性验证（+2%, +3.6%, +4%, +5.6%, +6%, +7.6%, +8%, +9.6%，续涨冲高回落全平重开）
  let sS = createInitialSevenNodeState({ side: 'SHORT', baseAmountU: 100, entryPrice: 100 });
  for (const p of [102, 103.6, 104, 105.6, 106, 107.6, 108, 109.6]) {
    sS = runStaircaseTick(sS, p).nextState;
  }
  assert.equal(sS.currentNode, 8);
  assert.equal(sS.phase, 'FULL_B_9_6_LOOP');
  assert.equal(sS.legA.amountU, 0);
  assert.equal(sS.legB.amountU, 100);
  assert.equal(sS.hedge.amountU, 100);
  assert.ok(Math.abs(calcTotalLegALossU(sS.legA) - 5) < 1e-6);
  const sSPeak = runStaircaseTick(sS, 120); // 峰值盈利 > 6%
  const sSClear = runStaircaseTick(sSPeak.nextState, 116); // 差值 > 2%
  assert.equal(sSClear.decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');
  assert.equal(sSClear.nextState.side, 'SHORT');
  assert.equal(sSClear.nextState.legA.entryPrice, 116);
  assert.equal(sSClear.nextState.legA.tag, 'NORMAL');

  // 10G: StaircaseSimBridge 模拟盘 8 节点全闭环（独立 A / B / Hedge 持仓对象隔离）
  const bridge7 = new StaircaseSimBridge({
    getKlines1h: () => [{ high: 101, low: 100 }],
    persistToStorage: false,
  });
  let sim7: Position[] = [
    {
      symbol: 'SOLUSDT',
      side: PositionSide.LONG,
      amount: 1,
      initialAmount: 1,
      entryPrice: 100,
      markPrice: 100,
      liquidationPrice: 50,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'SOL_A_1',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
    },
  ];
  let bSeq = 1;
  const actions7 = {
    openHedge: (mainPos: Position, hedgeSide: PositionSide, amountU: number, execPrice: number) => {
      const existingH = sim7.find((p) => p.side === hedgeSide && p.amount > 0);
      const addQty = amountU / execPrice;
      if (existingH) {
        const totalQty = existingH.amount + addQty;
        existingH.entryPrice = (existingH.amount * existingH.entryPrice + addQty * execPrice) / totalQty;
        existingH.amount = totalQty;
        existingH.cost_usdt = (existingH.cost_usdt || 0) + amountU;
        return true;
      }
      sim7.push({
        symbol: mainPos.symbol,
        side: hedgeSide,
        amount: addQty,
        initialAmount: addQty,
        entryPrice: execPrice,
        markPrice: execPrice,
        liquidationPrice: 150,
        unrealizedPnL: 0,
        unrealizedPnLPercentage: 0,
        entryId: 'SOL_H_1',
        entryTime: Date.now(),
        mainPositionId: mainPos.entryId,
        cost_usdt: amountU,
        leverage: 20,
      });
      return true;
    },
    closeHedge: (hedgePos: Position) => {
      sim7 = sim7.filter((p) => p.entryId !== hedgePos.entryId);
      return true;
    },
    closeMain: (mainPos: Position) => {
      sim7 = sim7.filter((p) => p.entryId !== mainPos.entryId);
      return true;
    },
    closePair: (mainPos: Position, hedgePos: Position) => {
      sim7 = sim7.filter((p) => p.entryId !== mainPos.entryId && p.entryId !== hedgePos.entryId);
      return true;
    },
    addMainLeg: () => null,
    reverseOpenMain: () => null,
    cutMainA: (mainPos: Position, cutAmountU: number, execPrice: number) => {
      const curU = mainPos.cost_usdt || mainPos.amount * mainPos.entryPrice;
      const cutU = Math.min(curU, cutAmountU);
      const cutQty = mainPos.amount * (cutU / curU);
      mainPos.amount -= cutQty;
      mainPos.cost_usdt = Math.max(0, curU - cutU);
      if (mainPos.amount <= 1e-6) {
        sim7 = sim7.filter((p) => p.entryId !== mainPos.entryId);
      }
      return { filledQty: cutQty, avgPrice: execPrice, filledAmountU: cutU };
    },
    openOrAddSubLedgerB: (sym: string, side: PositionSide, addAmountU: number, execPrice: number, reason: string) => {
      const addQty = addAmountU / execPrice;
      const existingB = sim7.find((p) => p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX));
      if (existingB) {
        const totalQty = existingB.amount + addQty;
        existingB.entryPrice = (existingB.amount * existingB.entryPrice + addQty * execPrice) / totalQty;
        existingB.amount = totalQty;
        existingB.cost_usdt = (existingB.cost_usdt || 0) + addAmountU;
        return { filledQty: addQty, avgPrice: execPrice, filledAmountU: addAmountU };
      }
      sim7.push({
        symbol: sym,
        side,
        amount: addQty,
        initialAmount: addQty,
        entryPrice: execPrice,
        markPrice: execPrice,
        liquidationPrice: 50,
        unrealizedPnL: 0,
        unrealizedPnLPercentage: 0,
        entryId: `${SEVEN_NODE_LEG_B_PREFIX}${bSeq++}`,
        entryTime: Date.now(),
        cost_usdt: addAmountU,
        leverage: 20,
        triggerReason: reason,
      });
      return { filledQty: addQty, avgPrice: execPrice, filledAmountU: addAmountU };
    },
    mergeBIntoMainA: (_sym: string, _side: PositionSide, mainPos: Position | null, legBPos: Position | null, restoreU: number | null, promoteB: boolean, execPrice: number) => {
      if (promoteB && legBPos) {
        legBPos.entryId = 'SOL_PROMOTED_A';
        sim7 = sim7.filter((p) => !mainPos || p.entryId !== mainPos.entryId);
        return true;
      }
      if (mainPos && legBPos) {
        const totalQty = mainPos.amount + legBPos.amount;
        mainPos.entryPrice = (mainPos.amount * mainPos.entryPrice + legBPos.amount * legBPos.entryPrice) / totalQty;
        mainPos.amount = totalQty;
        mainPos.cost_usdt = (mainPos.cost_usdt || 0) + (legBPos.cost_usdt || 0);
        sim7 = sim7.filter((p) => p.entryId !== legBPos.entryId);
      }
      if (mainPos && restoreU && restoreU > 0) {
        const q = restoreU / execPrice;
        mainPos.amount += q;
        mainPos.cost_usdt = (mainPos.cost_usdt || 0) + restoreU;
      }
      return true;
    },
    fullClearAndReopenA: (sym: string, side: PositionSide, reopenAmountU: number, execPrice: number) => {
      sim7 = [
        {
          symbol: sym,
          side,
          amount: reopenAmountU / execPrice,
          initialAmount: reopenAmountU / execPrice,
          entryPrice: execPrice,
          markPrice: execPrice,
          liquidationPrice: 35,
          unrealizedPnL: 0,
          unrealizedPnLPercentage: 0,
          entryId: 'SOL_REOPEN_A',
          entryTime: Date.now(),
          cost_usdt: reopenAmountU,
          leverage: 20,
        },
      ];
      return true;
    },
  };

  bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 100, slotTotalAmountU: 100, enabled: true, now: 1000, actions: actions7 });
  // 急跌至 95（同时跨越节点 1、2、3），必须同时存在独立 A(50U)、独立 B(25U)、对冲(50U) 共 3 条持仓记录！
  const rJump = bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 95, slotTotalAmountU: 100, enabled: true, now: 2000, actions: actions7 });
  assert.equal(rJump?.state.sevenNodeState?.currentNode, 3);
  assert.equal(sim7.length, 3, '节点 3 后 A/B/Hedge 必须为 3 条独立子账本持仓');
  assert.equal(sim7.find((p) => p.entryId === 'SOL_A_1')?.cost_usdt, 50);
  assert.equal(sim7.find((p) => p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX))?.cost_usdt, 25);
  assert.equal(sim7.find((p) => p.entryId === 'SOL_H_1')?.cost_usdt, 50);
  // 继续推进至节点 8（9.6%），原 A 归零移除，剩余 B(100U) 与 Hedge(100U)
  for (const p of [94.4, 94, 92.4, 92, 90.4]) {
    bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: p, slotTotalAmountU: 100, enabled: true, now: 3000 + Math.round(p * 10), actions: actions7 });
  }
  assert.equal(sim7.length, 2, '节点 8 后原 A 应归零移除，仅余 B(100U) 与 Hedge(100U)');
  assert.equal(bridge7.getSymbolState('SOLUSDT')?.sevenNodeState?.currentNode, 8);
  assert.equal(bridge7.getSymbolState('SOLUSDT')?.sevenNodeState?.phase, 'FULL_B_9_6_LOOP');
  // 续跌冲高至 85 (盈利约 10.4% >= 6%) -> 回调至 86.2 (差值约 1.26% < 2%) 暂不全平 -> 回调至 87.5 (差值约 2.63% >= 2%) 全平重开新 A
  bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 85, slotTotalAmountU: 100, enabled: true, now: 5000, actions: actions7 });
  const rHold10G = bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 86.2, slotTotalAmountU: 100, enabled: true, now: 5500, actions: actions7 });
  assert.ok(!rHold10G?.events.includes('NODE_8:FULL_CLEAR_AND_REOPEN_A'), '差值约 1.26% < 2% 应继续持有');
  const rReopen = bridge7.stepSymbol({ symbol: 'SOLUSDT', sameSymbolPositions: sim7, markPrice: 87.5, slotTotalAmountU: 100, enabled: true, now: 6000, actions: actions7 });
  assert.ok(rReopen?.events.includes('NODE_8:FULL_CLEAR_AND_REOPEN_A') || rReopen?.events.includes('NODE_7:FULL_CLEAR_AND_REOPEN_A'));
  assert.equal(sim7.length, 1);
  assert.equal(sim7[0].entryId, 'SOL_REOPEN_A');
  assert.equal(sim7[0].cost_usdt, 100);
  assert.equal(rReopen?.state.sevenNodeState?.legA.tag, 'NORMAL');

  // 10G: 自定义起始亏损比例、12根1H平均振幅范围、缓冲与回调阈值校验
  const defTh = buildNodeThresholdsFromStartPct(2);
  assert.deepEqual(defTh.longNodeThresholds, DEFAULT_STAIRCASE_CONFIG.longNodeThresholds);
  assert.deepEqual(defTh.shortNodeThresholds, DEFAULT_STAIRCASE_CONFIG.shortNodeThresholds);
  const shiftedTh = buildNodeThresholdsFromStartPct(4);
  assert.deepEqual(shiftedTh.longNodeThresholds, [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16, -0.192]);
  const sampleK25 = Array.from({ length: 12 }, () => ({ high: 102.5, low: 100 }));
  const sampleK45 = Array.from({ length: 12 }, () => ({ high: 104.5, low: 100 }));
  assert.equal(evaluate1hAmplitude(sampleK25, 12, null, { minPct: 2, maxPct: 4 }).activeStep.step, 2);
  assert.equal(evaluate1hAmplitude(sampleK25, 12, null, { minPct: 3, maxPct: 5 }).activeStep.step, 1);
  assert.equal(evaluate1hAmplitude(sampleK45, 12, null, { minPct: 2, maxPct: 4 }).activeStep.step, 3);
  const reversedRange = evaluate1hAmplitude(sampleK25, 12, null, { minPct: 4, maxPct: 2 });
  assert.equal(reversedRange.activeStep.step, 2, '上下限填反时应自动规范化不崩溃');
  console.log('✅ 测试 10 通过：8 节点顺序触发、急跌跳节点、防双倍负债、A+B vs H分流、9.6%后闭环、多空对称、模拟盘闭环及动态参数校验全部通过');

  // ------------------------------------------------------------------
  // 11. 12 根 1H K 线平均振幅 4 档动态参数测试
  // ------------------------------------------------------------------
  console.log('\n[测试 11] 12根1H平均振幅 (high-low)/open、4档边界匹配、B倍数/比例定制与模拟盘联动验证...');

  const mk12 = (amp: number) =>
    Array.from({ length: 12 }, () => ({ open: 100, high: 100 + amp * 100, low: 100 }));

  // 11A: 公式 (high - low) / open 仅取最近 12 根并忽略 open <= 0
  const mixedK = [
    { open: 100, high: 199, low: 100 }, // 第 1 根超出 12 根窗口应忽略
    ...Array.from({ length: 11 }, () => ({ open: 100, high: 102.4, low: 100 })),
    { open: 0, high: 120, low: 80 }, // open<=0 应忽略
  ];
  const calcMixed = calcAvg1HKlineAmplitude(mixedK, 12);
  assert.ok(Math.abs(calcMixed - 0.024) < 1e-6, `期望均幅 0.024，实际 ${calcMixed}`);

  // 11B: 4 档默认连续边界与步长/B触发阈值（8 节点：4次砍/冲 + 4次B补仓）
  const tierCases: Array<{ amp: number; id: string; step: number; legB: number; nodes: number[] }> = [
    { amp: 0.0, id: 'TIER_1_LOW', step: 0.02, legB: 0.036, nodes: [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08, -0.096] },
    { amp: 0.02, id: 'TIER_1_LOW', step: 0.02, legB: 0.036, nodes: [-0.02, -0.036, -0.04, -0.056, -0.06, -0.076, -0.08, -0.096] },
    { amp: 0.021, id: 'TIER_2_MILD', step: 0.03, legB: 0.054, nodes: [-0.03, -0.054, -0.06, -0.084, -0.09, -0.114, -0.12, -0.144] },
    { amp: 0.03, id: 'TIER_2_MILD', step: 0.03, legB: 0.054, nodes: [-0.03, -0.054, -0.06, -0.084, -0.09, -0.114, -0.12, -0.144] },
    { amp: 0.031, id: 'TIER_3_HIGH', step: 0.04, legB: 0.072, nodes: [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16, -0.192] },
    { amp: 0.04, id: 'TIER_3_HIGH', step: 0.04, legB: 0.072, nodes: [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16, -0.192] },
    { amp: 0.045, id: 'TIER_4_EXTREME', step: 0.05, legB: 0.09, nodes: [-0.05, -0.09, -0.1, -0.14, -0.15, -0.19, -0.2, -0.24] },
  ];
  for (const tc of tierCases) {
    const resolved = resolveVolatilityTier(tc.amp, DEFAULT_FOUR_TIER_VOLATILITY_CONFIG);
    assert.equal(resolved.tier.id, tc.id, `均幅 ${tc.amp} 应命中 ${tc.id}`);
    assert.ok(Math.abs(resolved.getCutAndHedgeLossThreshold(1) - tc.step) < 1e-9);
    assert.ok(Math.abs(resolved.getCutAndHedgeLossThreshold(2) - tc.step * 2) < 1e-9);
    assert.ok(Math.abs(resolved.legBTriggerLossRatio - tc.legB) < 1e-9);
    const mapped = buildSevenNodeParamsFromTier(resolved);
    assert.deepEqual(mapped.longNodeThresholds, tc.nodes);
    assert.deepEqual(mapped.shortNodeThresholds, tc.nodes.map((v) => -v));
  }

  // 11C: 自定义倍数与比例（cutRatio=0.2, hedgeOpenRatio=0.3, legBAddRatio=0.15, multiplier=1.5）
  const customFourTier = normalizeFourTierVolatilityConfig({
    ...DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
    tiers: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG.tiers.map((t) =>
      t.id === 'TIER_1_LOW'
        ? { ...t, legBLossMultiplier: 1.5, cutRatio: 0.2, hedgeOpenRatio: 0.3, legBAddRatio: 0.15 }
        : t
    ),
  });
  const customResolved = resolveVolatilityTier(0.01, customFourTier);
  assert.ok(Math.abs(customResolved.legBTriggerLossRatio - 0.03) < 1e-9);
  const customMapped = buildSevenNodeParamsFromTier(customResolved);
  let customState = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const customCfg = {
    ...DEFAULT_STAIRCASE_CONFIG,
    ...customMapped,
  };
  customState = runStaircaseTick(customState, 98, customCfg).nextState; // 节点 1 (-2%)
  assert.equal(customState.currentNode, 1);
  assert.equal(customState.legA.amountU, 80); // 砍 20%
  assert.equal(customState.hedge.amountU, 30); // 对冲 30%
  customState = runStaircaseTick(customState, 97, customCfg).nextState; // 节点 2 (-3% = 2% * 1.5)
  assert.equal(customState.currentNode, 2);
  assert.equal(customState.legB.amountU, 15); // 原 B 15%

  // 11D: StaircaseSimBridge 端到端自动匹配第 2 档（2.5% 均幅 -> -3% 砍A/对冲，-5.4% 开B，-6% 再砍A/对冲）
  const bridgeTier2 = new StaircaseSimBridge({
    persistToStorage: false,
    getKlines1h: () => mk12(0.025),
  });
  const mkPos = (overrides: Partial<Position> & Pick<Position, 'symbol' | 'side' | 'amount' | 'entryPrice' | 'entryId'>): Position => ({
    markPrice: overrides.entryPrice,
    liquidationPrice: overrides.side === PositionSide.LONG ? overrides.entryPrice * 0.5 : overrides.entryPrice * 1.5,
    unrealizedPnL: 0,
    unrealizedPnLPercentage: 0,
    entryTime: 1000,
    ...overrides,
  });
  const simT2: Position[] = [mkPos({ symbol: 'AVAXUSDT', side: PositionSide.LONG, amount: 1, entryPrice: 100, markPrice: 100, cost_usdt: 100, entryId: 'AVAX_A' })];
  const tier2Actions = {
    openHedge: (main: Position, side: PositionSide, amtU: number, price: number) => {
      const existing = simT2.find((p) => p.side === side && Boolean(p.mainPositionId));
      if (existing) {
        existing.amount += amtU / price;
        existing.cost_usdt = (existing.cost_usdt || 0) + amtU;
      } else {
        simT2.push(mkPos({ symbol: main.symbol, side, amount: amtU / price, entryPrice: price, markPrice: price, cost_usdt: amtU, mainPositionId: main.entryId, entryId: 'AVAX_H' }));
      }
      return true;
    },
    closeHedge: () => true,
    closeMain: () => true,
    closePair: () => true,
    addMainLeg: () => null,
    reverseOpenMain: () => null,
    cutMainA: (main: Position, cutU: number, price: number) => {
      const qty = Math.min(main.amount, cutU / price);
      main.amount -= qty;
      main.cost_usdt = Math.max(0, (main.cost_usdt || 0) - cutU);
      return { filledQty: qty, avgPrice: price, filledAmountU: cutU };
    },
    openOrAddSubLedgerB: (symbol: string, side: PositionSide, addU: number, price: number) => {
      const existing = simT2.find((p) => p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX));
      if (existing) {
        existing.amount += addU / price;
        existing.cost_usdt = (existing.cost_usdt || 0) + addU;
      } else {
        simT2.push(mkPos({ symbol, side, amount: addU / price, entryPrice: price, markPrice: price, cost_usdt: addU, entryId: `${SEVEN_NODE_LEG_B_PREFIX}AVAX` }));
      }
      return { filledQty: addU / price, avgPrice: price, filledAmountU: addU };
    },
  };
  const rT2Init = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 100, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 1000, actions: tier2Actions });
  assert.equal(rT2Init?.state.resolvedVolatilityTier?.tier.id, 'TIER_2_MILD');
  assert.equal(rT2Init?.state.sevenNodeState?.currentNode, 0);
  // -2.5% 未达第 2 档步长 3%，应保持节点 0
  const rT2Hold = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 97.5, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 2000, actions: tier2Actions });
  assert.equal(rT2Hold?.state.sevenNodeState?.currentNode, 0);
  // -3.0% 触发节点 1
  const rT2N1 = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 97, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 3000, actions: tier2Actions });
  assert.equal(rT2N1?.state.sevenNodeState?.currentNode, 1);
  // -5.4% 触发节点 2（原 B 开仓 = 3% * 1.8 = 5.4%）
  const rT2N2 = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 94.6, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 4000, actions: tier2Actions });
  assert.equal(rT2N2?.state.sevenNodeState?.currentNode, 2);
  // -6.0% 触发节点 3（第 2 次砍 A / 开对冲）
  const rT2N3 = bridgeTier2.stepSymbol({ symbol: 'AVAXUSDT', sameSymbolPositions: simT2, markPrice: 94, slotTotalAmountU: 100, fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 5000, actions: tier2Actions });
  assert.equal(rT2N3?.state.sevenNodeState?.currentNode, 3);
  console.log('✅ 测试 11 通过：4档波动率计算、连续边界匹配、自定义倍数/比例及模拟盘动态联动全部通过');

  // ------------------------------------------------------------------
  // 12. 授权修复 1~5 与实盘 8 节点异步闭环回归验证
  // ------------------------------------------------------------------
  console.log('\n[测试 12] 修复 1~5（清零旧负债/maxRounds拦截/非对称比例/兜底阈值对齐）与实盘 stepLiveSymbol 验证...');

  // 12A: buildNodeThresholdsFromStartPct(4) 精确对齐 4/7.2/8/11.2/12/15.2/16/19.2%
  const built4 = buildNodeThresholdsFromStartPct(4);
  assert.deepEqual(built4.longNodeThresholds, [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16, -0.192]);
  assert.deepEqual(built4.shortNodeThresholds, [0.04, 0.072, 0.08, 0.112, 0.12, 0.152, 0.16, 0.192]);

  // 12B: 自定义非对称比例仍可正常触发节点 8 回原 A 开仓价解套 & 节点 8 续跌全平重建
  const asymCfg = {
    ...DEFAULT_STAIRCASE_CONFIG,
    cutRatio: 0.2,
    hedgeOpenRatio: 0.3,
    legBAddRatio: 0.2,
    legBAddRatios: [0.2, 0.2, 0.2, 0.2],
  };
  let asym = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const p of [98, 96.4, 96, 94.4, 94, 92.4, 92, 90.4]) {
    asym = runStaircaseTick(asym, p, asymCfg).nextState;
  }
  assert.equal(asym.currentNode, 8);
  assert.ok(Math.abs(asym.legB.amountU - 80) < 1e-6);
  assert.ok(Math.abs(asym.hedge.amountU - 120) < 1e-6);
  const asymRestore = runStaircaseTick(asym, 100, asymCfg);
  assert.equal(asymRestore.decisions[0].action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(asymRestore.nextState.legA.realizedCutLossU, 0);
  assert.equal(asymRestore.nextState.legA.debtAmountU, 0);
  const asymPeak = runStaircaseTick(asym, 85, asymCfg); // 对冲盈利 >= 6%
  const asymClear = runStaircaseTick(asymPeak.nextState, 87.5, asymCfg); // 差值 >= 2%
  assert.equal(asymClear.decisions[0].action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');

  // 12C: stepLiveSymbol 交易所净持仓下保留独立原 A/B 子账本、失败不推进并退避、maxRounds=1 收尾为 ALL_DONE
  const liveBridge = new StaircaseSimBridge({
    persistToStorage: false,
    getKlines1h: () => mk12(0.035), // 命中第 3 档：4 / 7.2 / 8 / 11.2 / 12 / 15.2 / 16 / 19.2%
  });
  const liveCalls: Array<{ purpose: string; action: string; side: PositionSide; quantity?: number; amountUsdt?: number }> = [];
  let shouldFailOrder = false;
  const mockExec = async (req: {
    symbol: string;
    exchange: 'BINANCE' | 'OKX';
    side: PositionSide;
    action: 'OPEN' | 'CLOSE';
    quantity?: number;
    amountUsdt?: number;
    leverage: number;
    reason: string;
    purpose: string;
  }) => {
    liveCalls.push({ purpose: req.purpose, action: req.action, side: req.side, quantity: req.quantity, amountUsdt: req.amountUsdt });
    if (shouldFailOrder) {
      return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: 'MOCK_EXCHANGE_FAIL' };
    }
    const qty = req.quantity ?? ((req.amountUsdt || 0) / 100);
    return { success: true, filledQty: qty, avgPrice: 100, filledAmountU: req.amountUsdt ?? qty * 100, orderId: 'LIVE_1' };
  };

  let nettedPositions: Position[] = [
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.LONG, amount: 1, entryPrice: 100, markPrice: 100, cost_usdt: 100, entryId: 'BIN_L' }),
  ];

  // 初始化节点 0
  const l0 = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 100, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 1000, executeOrder: mockExec,
  });
  assert.equal(l0?.state.sevenNodeState?.currentNode, 0);

  // 节点 1（-4%，96）：砍 A 25U + 开空对冲 25U
  const l1 = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 96, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 2000, executeOrder: mockExec,
  });
  assert.equal(l1?.state.sevenNodeState?.currentNode, 1);
  assert.equal(l1?.state.sevenNodeState?.legA.amountU, 75);
  assert.equal(l1?.state.sevenNodeState?.hedge.amountU, 25);

  // 模拟交易所净持仓返回（含空单对冲），节点 2（92.8）下单失败应不推进
  nettedPositions = [
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.LONG, amount: 0.75, entryPrice: 100, markPrice: 92.8, cost_usdt: 75, entryId: 'BIN_L' }),
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.SHORT, amount: 0.2604, entryPrice: 96, markPrice: 92.8, cost_usdt: 25, entryId: 'BIN_S' }),
  ];
  shouldFailOrder = true;
  const l2Fail = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 92.8, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 3000, executeOrder: mockExec,
  });
  assert.equal(l2Fail?.state.sevenNodeState?.currentNode, 1, '下单失败严禁推进节点');
  shouldFailOrder = false;

  // 退避窗口内不重复下单；退避过后成功进入节点 2 并保持原 A / 原 B 独立
  const l2Backoff = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 92.8, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 4000, executeOrder: mockExec,
  });
  assert.equal(l2Backoff, null, '失败退避期内必须拦截重试');

  const l2Ok = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 92.8, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 10000, executeOrder: mockExec,
  });
  assert.equal(l2Ok?.state.sevenNodeState?.currentNode, 2);
  assert.equal(l2Ok?.state.sevenNodeState?.legA.amountU, 75);
  assert.equal(l2Ok?.state.sevenNodeState?.legB.amountU, 25);

  // 即使交易所净持仓把 A+B 合并显示为 100U@98.2，子账本 A(75) 与 B(25) 仍绝不能被污染合并！
  nettedPositions = [
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.LONG, amount: 1.019, entryPrice: 98.2, markPrice: 92.0, cost_usdt: 100, entryId: 'BIN_L' }),
    mkPos({ symbol: 'DOGEUSDT', side: PositionSide.SHORT, amount: 0.2604, entryPrice: 96, markPrice: 92.0, cost_usdt: 25, entryId: 'BIN_S' }),
  ];
  for (const p of [92, 88.8, 88, 84.8, 84, 80.8]) {
    await liveBridge.stepLiveSymbol({
      symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: p, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
      fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 11000 + Math.round((100 - p) * 100), executeOrder: mockExec,
    });
  }
  const st8 = liveBridge.getSymbolState('DOGEUSDT');
  assert.equal(st8?.sevenNodeState?.currentNode, 8);
  assert.equal(st8?.sevenNodeState?.phase, 'FULL_B_9_6_LOOP');
  assert.equal(st8?.sevenNodeState?.legA.amountU, 0);
  assert.equal(st8?.sevenNodeState?.legB.amountU, 100);
  assert.equal(st8?.sevenNodeState?.hedge.amountU, 100);

  // 验证节点 7 砍仓 A 只传了部分数量（未全平主侧），保护原 B 不被误平
  const cut7Call = [...liveCalls].reverse().find((c) => c.purpose === 'CUT_A');
  assert.ok(cut7Call?.quantity && cut7Call.quantity > 0 && cut7Call.quantity < 0.3, '节点7砍A必须按剩余A精确数量部分平仓');

  // 节点 8 续跌冲高回落：maxRounds=1 时应仅全平收尾变为 ALL_DONE，不再发 REOPEN_A！
  const reopenCountBefore = liveCalls.filter((c) => c.purpose === 'REOPEN_A').length;
  await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 70, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 20000, executeOrder: mockExec,
  });
  const holdRes = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 71.0, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 20500, executeOrder: mockExec,
  });
  assert.equal(holdRes?.state.stage, 'RUNNING', '回调差值约 1% < 2% 应继续持有');
  const doneRes = await liveBridge.stepLiveSymbol({
    symbol: 'DOGEUSDT', sameSymbolPositions: nettedPositions, markPrice: 75, exchange: 'BINANCE', leverage: 20, maxRounds: 1,
    fourTierVolatilityConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG, enabled: true, now: 21000, executeOrder: mockExec,
  });
  assert.equal(doneRes?.state.stage, 'ALL_DONE');
  assert.equal(doneRes?.state.completedRounds, 1);
  assert.equal(liveCalls.filter((c) => c.purpose === 'REOPEN_A').length, reopenCountBefore, '已达maxRounds=1严禁继续REOPEN_A');

  console.log('✅ 测试 12 通过：修复1~5与实盘8节点异步闭环（子账本隔离/失败退避/精确减A/ALL_DONE拦截）全部通过');

  // ------------------------------------------------------------------
  // 13. MarketSimulator 联调回归：节点1砍仓+开对冲无死锁 / 复开清旧态 / 高单价小币数保留 / reverseOpenMain 单位
  // ------------------------------------------------------------------
  console.log('\n[测试 13] MarketSimulator 真实联调：DOGS -2.78% 节点1开对冲、复开重置、BTC 小数量保留与金额口径...');
  const hadWin13 = 'window' in globalThis;
  const prevWin13 = (globalThis as { window?: unknown }).window;
  const hadLs13 = 'localStorage' in globalThis;
  const prevLs13 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs13 = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockLs13, speechSynthesis: null },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLs13,
    configurable: true,
    writable: true,
  });

  try {
    const { MarketSimulator } = await import('../services/marketSimulator');
    const simSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      profit: {
        ...DEFAULT_SETTINGS.profit,
        enabled: false,
      },
      hedging: {
        ...DEFAULT_SETTINGS.hedging,
        enabled: false,
      },
      stopLoss: {
        ...DEFAULT_SETTINGS.stopLoss,
        hedgeProfitClear: false,
        callbackProfitClear: false,
        amputationEnabled: false,
        staircaseAntiLiqEnabled: true,
        staircaseMaxRounds: 2,
        staircaseFourTierConfig: DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
      },
      system: {
        ...DEFAULT_SETTINGS.system,
        realTrading: false,
        okxSimulated: false,
        voiceBroadcast: false,
      },
    };

    const dogsEntry = 0.00002252;
    const dogsAmount = 100 / dogsEntry;
    const dogsInitPos: Position = {
      symbol: 'DOGS',
      side: PositionSide.SHORT,
      amount: dogsAmount,
      initialAmount: dogsAmount,
      entryPrice: dogsEntry,
      markPrice: dogsEntry,
      liquidationPrice: dogsEntry * 1.5,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'DOGS_MAIN_1',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
      isReopened: true,
    };

    const sim = new MarketSimulator(
      { marginBalance: 1000, totalBalance: 1000, totalUnrealizedPnL: 0, availableBalance: 900, marginRatio: 0, maintenanceMargin: 0 } as any,
      [dogsInitPos],
      simSettings,
      () => {},
      [],
      [],
      []
    );
    (sim as any).bootTime = 0;

    // 13A: DOGS 空单亏损 2.78%（超过第 1 档节点 1 阈值 2.0%）
    const dogsLossPrice = dogsEntry * 1.0278;
    sim.updateRealPrices({ DOGS: dogsLossPrice });
    sim.tick(true);

    const posAfterN1 = sim.getPositions().filter((p) => p.symbol === 'DOGS');
    const stAfterN1 = sim.staircaseSimBridge.getSymbolState('DOGS');
    assert.equal(stAfterN1?.sevenNodeState?.currentNode, 1, 'DOGS -2.78% 必须成功推进至节点 1');
    const legAAfterN1 = posAfterN1.find((p) => p.side === PositionSide.SHORT);
    const hedgeAfterN1 = posAfterN1.find((p) => p.side === PositionSide.LONG);
    assert.ok(legAAfterN1 && legAAfterN1.cost_usdt && Math.abs(legAAfterN1.cost_usdt - 75) < 0.2, '原 A 必须砍仓 25U 剩 ~75U');
    assert.ok(hedgeAfterN1 && hedgeAfterN1.amount > 0, '节点 1 砍 A 后必须成功开出反向多单对冲，绝不能被 isHedged 死锁拦截');
    assert.equal(legAAfterN1?.isHedged, true);

    // 同一亏损价再次 tick 不得重复砍仓
    sim.tick(true);
    const legAAfterSecondTick = sim.getPositions().find((p) => p.symbol === 'DOGS' && p.side === PositionSide.SHORT);
    assert.ok(legAAfterSecondTick && Math.abs((legAAfterSecondTick.cost_usdt || 0) - 75) < 0.2, '节点 1 已完成时不得连续砍仓');

    // 13B: 即使外部留下了 ALL_DONE 旧状态，只要主仓平仓/换成新的 entryId（复开仓位），必须自动重置重新守护
    const prevState = sim.staircaseSimBridge.getSymbolState('DOGS')!;
    (sim.staircaseSimBridge as any).states.set('DOGS', {
      ...prevState,
      stage: 'ALL_DONE',
      completedRounds: 2,
      trackedLegAEntryId: 'DOGS_MAIN_1',
    });
    sim.closePair(legAAfterN1!.entryId, hedgeAfterN1!.entryId, '手动全平');
    assert.equal(sim.staircaseSimBridge.getSymbolState('DOGS'), null, 'closePair 全平后必须立即清理旧阶梯状态');

    const reopenedEntry = 0.00003;
    sim.updateRealPrices({ DOGS: reopenedEntry });
    sim.openPosition('DOGS', PositionSide.SHORT, 100, reopenedEntry, undefined, undefined, undefined, {
      isReopened: true,
      reopenCount: 2,
    });
    // 再人为注入一份残留 ALL_DONE 旧状态（模拟本地缓存未经过 closePair 直接重载后的新 entryId 复开）
    const reopenedPos = sim.getPositions().find((p) => p.symbol === 'DOGS')!;
    (sim.staircaseSimBridge as any).states.set('DOGS', {
      ...prevState,
      stage: 'ALL_DONE',
      completedRounds: 2,
      trackedLegAEntryId: 'DOGS_MAIN_OLD_CLOSED',
    });
    assert.notEqual(reopenedPos.entryId, 'DOGS_MAIN_OLD_CLOSED');

    sim.updateRealPrices({ DOGS: reopenedEntry * 1.0278 });
    sim.tick(true);
    const reopenedState = sim.staircaseSimBridge.getSymbolState('DOGS');
    assert.equal(reopenedState?.stage, 'RUNNING', '复开新仓位不得沿用旧 ALL_DONE 卡死');
    assert.equal(reopenedState?.sevenNodeState?.currentNode, 1, '复开新仓位达到 -2.78% 应重新触发节点 1');
    assert.equal(
      sim.getPositions().filter((p) => p.symbol === 'DOGS').length,
      2,
      '复开新仓位触发节点 1 后应持有原 A 与对冲单'
    );

    // 13C: 高单价小币数（如 BTC 0.0002 个 = 20U）在第 1 档（0~2%）砍仓至节点 5（-6%）后剩余 0.00005 BTC (5U) 不得被 cutMainAForSevenNode <=0.0001 误删
    const btcEntry = 100_000;
    sim.openPosition('BTC', PositionSide.LONG, 20, btcEntry);
    // 第 1 档阈值：-2%(N1), -3.6%(N2), -4%(N3), -5.6%(N4), -6%(N5)
    sim.updateRealPrices({ BTC: 96_000 }); // -4% (节点 1->2->3)
    sim.tick(true);
    sim.updateRealPrices({ BTC: 94_000 }); // -6% (节点 4->5, 此时原A 剩 5U = 0.00005 BTC)
    sim.tick(true);
    const btcState = sim.staircaseSimBridge.getSymbolState('BTC');
    assert.equal(btcState?.sevenNodeState?.currentNode, 5, 'BTC 在第 1 档 -6% 应停在节点 5');
    const btcLegA = ((sim as any).positions as Position[]).find(
      (p) => p.symbol === 'BTC' && !p.mainPositionId && !p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX)
    );
    assert.ok(btcLegA && btcLegA.amount > 0 && btcLegA.amount < 0.0001, 'BTC 小数量剩余 5U 原A在节点5后不得被 cutMainAForSevenNode 误删');

    // 13D: reverseOpenMain / fullClearAndReopenA 通过 MarketSimulator.openPosition 传入 USDT 金额而非币数（无二次除价）
    const revPrice = 0.00004;
    sim.openPosition('PEPE', PositionSide.LONG, 100, revPrice);
    const pepePos = sim.getPositions().find((p) => p.symbol === 'PEPE');
    assert.ok(pepePos && Math.abs(pepePos.amount * pepePos.entryPrice - 100) < 0.1, 'openPosition 按 USDT 金额开仓必须准确');

    // 13E: 7 节点独立交易流水验证（砍仓、原 B 开/加仓、对冲加仓、节点 5 清退还原、trimMainPositionQuantity）
    const dogsCutLogs = sim.tradeLogs.filter(
      (l) => l.symbol === 'DOGS' && l.status === 'CLOSED' && l.log_role === 'PROCESS_CUT'
    );
    assert.equal(dogsCutLogs.length, 2, 'DOGS 两轮节点 1 砍仓应各生成 1 条独立 PROCESS_CUT 流水');
    assert.ok(Math.abs(dogsCutLogs[0].cost_usdt - 25) < 0.2, 'DOGS 砍仓流水 cost_usdt 应约等于 25U');
    assert.ok((dogsCutLogs[0].profit_usdt || 0) < 0, 'DOGS 亏损砍仓流水 profit_usdt 应为负值');

    const btcLogsBeforeUnwind = sim.tradeLogs.filter((l) => l.symbol === 'BTC');
    const btcCuts = btcLogsBeforeUnwind.filter((l) => l.status === 'CLOSED' && l.log_role === 'PROCESS_CUT');
    const btcBRefills = btcLogsBeforeUnwind.filter((l) => l.log_role === 'PROCESS_REFILL' && !l.is_hedge);
    const btcHedgeRefills = btcLogsBeforeUnwind.filter((l) => l.log_role === 'PROCESS_REFILL' && l.is_hedge);
    assert.equal(btcCuts.length, 3, 'BTC 推进至节点 5（N1/N3/N5）必须生成 3 条独立 PROCESS_CUT 砍仓流水');
    assert.equal(btcBRefills.length, 2, 'BTC 推进至节点 5（N2/N4）必须生成 2 条独立原 B PROCESS_REFILL 流水');
    assert.equal(btcHedgeRefills.length, 2, 'BTC 推进至节点 5（N3/N5）必须生成 2 条独立防爆对冲加仓流水');

    // 使用标准 100U 仓位验证节点 5 推进及回到原 A 开仓价触发清退还原（清对冲 + 合并 B->A + 补足 25U 缺口）
    sim.openPosition('AVAX', PositionSide.LONG, 100, 100);
    sim.updateRealPrices({ AVAX: 96 }); // N1->N2->N3
    sim.tick(true);
    sim.updateRealPrices({ AVAX: 94 }); // N4->N5
    sim.tick(true);
    sim.updateRealPrices({ AVAX: 100 }); // 回到原 A 开仓价，触发节点 5 清退还原
    sim.tick(true);

    const avaxLogsAfterUnwind = sim.tradeLogs.filter((l) => l.symbol === 'AVAX');
    const avaxCuts = avaxLogsAfterUnwind.filter((l) => l.status === 'CLOSED' && l.log_role === 'PROCESS_CUT');
    const avaxBRefillsAfterUnwind = avaxLogsAfterUnwind.filter((l) => l.log_role === 'PROCESS_REFILL' && !l.is_hedge);
    const avaxHedgeClose = avaxLogsAfterUnwind.filter((l) => l.status === 'CLOSED' && l.is_hedge);
    assert.equal(avaxCuts.length, 3, 'AVAX 节点 5 应生成 3 条独立 PROCESS_CUT 砍仓流水');
    assert.equal(avaxBRefillsAfterUnwind.length, 3, 'AVAX 节点 5 清退还原补足 25U 后应有 2 条原B开/加仓 + 1 条清退还原补仓流水');
    assert.equal(avaxHedgeClose.length, 1, 'AVAX 节点 5 清退还原应生成 1 条对冲平仓流水');

    const avaxLifecycle = classifyAndBuildLifecycles(
      avaxLogsAfterUnwind,
      ((sim as any).positions as Position[]).filter((p) => p.symbol === 'AVAX'),
      new Set<string>(),
      new Map<string, number>()
    );
    assert.equal(avaxLifecycle.lifecycleEntries.length, 1, 'AVAX 整个 7 节点砍/加/还原/平对冲流水应聚合为同一周期');
    assert.equal(avaxLifecycle.lifecycleEntries[0].cutCount, 3);
    assert.equal(avaxLifecycle.lifecycleEntries[0].refillCount, 5);

    // 13F: 节点 7 晋升 B 为 A + trimMainPositionQuantity 独立减仓流水校验
    sim.openPosition('SOL', PositionSide.LONG, 100, 100);
    sim.updateRealPrices({ SOL: 95 });
    sim.tick(true);
    sim.updateRealPrices({ SOL: 91.5 });
    sim.tick(true);
    const solLogsAtN7 = sim.tradeLogs.filter((l) => l.symbol === 'SOL');
    const solCutsAtN7 = solLogsAtN7.filter((l) => l.status === 'CLOSED' && l.log_role === 'PROCESS_CUT');
    const solBAtN7 = solLogsAtN7.filter((l) => l.log_role === 'PROCESS_REFILL' && !l.is_hedge);
    assert.equal(solCutsAtN7.length, 4, 'SOL 推进至节点 7（N1/N3/N5/N7）应生成 4 条独立砍仓流水');
    assert.equal(solBAtN7.length, 3, 'SOL 推进至节点 7（N2/N4/N6）应生成 3 条独立原 B 开/加仓流水');

    // 回到原 A 开仓价 100 -> 节点 7 晋升 B 为主仓 A
    sim.updateRealPrices({ SOL: 100 });
    sim.tick(true);
    const solPromotedPos = ((sim as any).positions as Position[]).find((p) => p.symbol === 'SOL');
    assert.ok(solPromotedPos && solPromotedPos.entryId.startsWith('MAIN_'), '节点 7 还原后原 B 应晋升为 MAIN_ 主仓');
    const solPromotedOpenLog = sim.tradeLogs.find(
      (l) => l.symbol === 'SOL' && l.entry_id === solPromotedPos!.entryId && l.status === 'OPEN'
    );
    assert.ok(solPromotedOpenLog, '原 B 晋升为主仓 A 后必须有对应的独立 OPEN 流水锚点');

    // trimMainPositionQuantity 单独减仓流水验证
    const trimRes = (sim as any).trimMainPositionQuantity(solPromotedPos, solPromotedPos!.amount * 0.25, 102, '清退还原测试减仓');
    assert.ok(trimRes && trimRes.filledQty > 0);
    const solTrimCut = sim.tradeLogs.find(
      (l) => l.symbol === 'SOL' && l.parent_entry_id === solPromotedPos!.entryId && l.status === 'CLOSED' && l.log_role === 'PROCESS_CUT'
    );
    assert.ok(solTrimCut && (solTrimCut.profit_usdt || 0) > 0, 'trimMainPositionQuantity 必须写入独立 PROCESS_CUT 减仓流水');

    console.log('✅ 测试 13 通过：MarketSimulator 联调闭环（节点1防死锁/复开清旧态/BTC小数量保留/金额口径/7节点独立交易流水）全部通过');
  } finally {
    if (hadWin13) {
      Object.defineProperty(globalThis, 'window', { value: prevWin13, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs13) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs13, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }

  // ------------------------------------------------------------------
  // 14. 智能匹配（4档动态）vs 手动固定模式、自定义均幅范围、K线根数、3轮原B比例 & 状态保留
  // ------------------------------------------------------------------
  console.log('\n[测试 14] AUTO_TIER / FIXED_MANUAL 模式切换、自定义区间、3轮原B比例与联调生效...');

  // 14A: 导出视图模型 StaircaseVolatilitySettings 字段契约检查
  const baseNormalized = normalizeFourTierVolatilityConfig(DEFAULT_FOUR_TIER_VOLATILITY_CONFIG);
  const viewSettings: StaircaseVolatilitySettings = toStaircaseVolatilitySettings(baseNormalized);
  assert.equal(viewSettings.mode, 'AUTO_TIER');
  assert.equal(viewSettings.lookbackBars1H, 12);
  assert.equal(viewSettings.tiers.length, 4);
  assert.deepEqual(viewSettings.tiers.map((t) => t.tierId), [1, 2, 3, 4]);
  assert.equal(viewSettings.tiers[0].minAvgAmplitudePct, 0);
  assert.equal(viewSettings.tiers[0].maxAvgAmplitudePct, 2);
  assert.equal(viewSettings.tiers[0].cutAndHedgeLossStepPct, 2);
  assert.equal(viewSettings.tiers[0].legBTriggerMultiplier, 1.8);
  assert.deepEqual(viewSettings.tiers[0].legBAddRatiosOfInitial, [0.25, 0.25, 0.25, 0.25]);
  assert.equal(viewSettings.manualFixed.fixedLossStepPct, 2);
  assert.equal(viewSettings.manualFixed.fixedLegBTriggerMultiplier, 1.8);
  assert.deepEqual(viewSettings.manualFixed.fixedLegBAddRatiosOfInitial, [0.25, 0.25, 0.25, 0.25]);

  // 14B: 自定义 1H 均幅区间 & 自定义 lookbackBars1H 在 AUTO_TIER 下动态生效
  const customAutoCfg = normalizeFourTierVolatilityConfig({
    ...baseNormalized,
    mode: 'AUTO_TIER',
    lookbackBars1H: 4,
    tiers: baseNormalized.tiers.map((t) =>
      t.id === 'TIER_2_MILD'
        ? {
            ...t,
            minAvgAmplitude: 0.015,
            maxAvgAmplitude: 0.035,
            inclusiveMin: true,
            inclusiveMax: true,
            cutAndHedgeStepLossRatio: 0.035,
            legBLossMultiplier: 1.5,
            cutRatio: 0.3,
            hedgeOpenRatio: 0.2,
            legBAddRatio: 0.2,
            legBAddRatios: [0.2, 0.25, 0.3, 0.25],
          }
        : t
    ),
    manualFixed: {
      fixedLossStepPct: 4.5,
      fixedLegBTriggerMultiplier: 1.6,
      fixedCutRatioOfInitial: 0.2,
      fixedHedgeOpenRatioOfInitial: 0.3,
      fixedLegBAddRatiosOfInitial: [0.15, 0.25, 0.3, 0.2],
    },
  });

  // 最近 4 根振幅为 2.5%（早期 8 根为 8%），lookbackBars1H=4 应只取最近 4 根 -> 命中自定义第 2 档 (1.5%~3.5%)
  const mixedKlines = [
    ...Array.from({ length: 8 }, () => ({ open: 100, high: 108, low: 100 })),
    ...Array.from({ length: 4 }, () => ({ open: 100, high: 102.5, low: 100 })),
  ];
  const avgLast4 = calcAvg1HKlineAmplitude(mixedKlines, customAutoCfg.lookbackBars1H);
  assert.ok(Math.abs(avgLast4 - 0.025) < 1e-6);
  const autoResolved = resolveActiveVolatilityThresholds(avgLast4, customAutoCfg);
  assert.equal(autoResolved.mode, 'AUTO_TIER');
  assert.equal(autoResolved.tier.id, 'TIER_2_MILD');
  assert.ok(Math.abs(autoResolved.tier.cutAndHedgeStepLossRatio - 0.035) < 1e-6);
  assert.ok(Math.abs(autoResolved.legBTriggerLossRatio - 0.0525) < 1e-6);
  assert.deepEqual(autoResolved.tier.legBAddRatios, [0.2, 0.25, 0.3, 0.25]);

  // 14C: 切换至 FIXED_MANUAL：忽略极端振幅（不跳档）且完整保留 AUTO_TIER 自定义档位
  const switchedManualCfg = normalizeFourTierVolatilityConfig({
    ...customAutoCfg,
    mode: 'FIXED_MANUAL',
  });
  assert.equal(switchedManualCfg.enabled, false);
  const manualAtLowAmp = resolveActiveVolatilityThresholds(0.005, switchedManualCfg);
  const manualAtExtremeAmp = resolveActiveVolatilityThresholds(0.18, switchedManualCfg);
  assert.equal(manualAtLowAmp.mode, 'FIXED_MANUAL');
  assert.equal(manualAtExtremeAmp.mode, 'FIXED_MANUAL');
  assert.ok(Math.abs(manualAtLowAmp.tier.cutAndHedgeStepLossRatio - 0.045) < 1e-6);
  assert.ok(Math.abs(manualAtExtremeAmp.tier.cutAndHedgeStepLossRatio - 0.045) < 1e-6);
  assert.ok(Math.abs(manualAtExtremeAmp.legBTriggerLossRatio - 0.072) < 1e-6);
  assert.equal(manualAtExtremeAmp.tier.cutRatio, 0.2);
  assert.equal(manualAtExtremeAmp.tier.hedgeOpenRatio, 0.3);
  assert.deepEqual(manualAtExtremeAmp.tier.legBAddRatios, [0.15, 0.25, 0.3, 0.2]);

  // 切换回 AUTO_TIER 后，原先编辑的第 2 档区间与比例必须完整保留
  const switchedBackAuto = normalizeFourTierVolatilityConfig({
    ...switchedManualCfg,
    mode: 'AUTO_TIER',
  });
  assert.equal(switchedBackAuto.enabled, true);
  assert.equal(switchedBackAuto.lookbackBars1H, 4);
  assert.equal(switchedBackAuto.tiers[1].minAvgAmplitude, 0.015);
  assert.deepEqual(switchedBackAuto.tiers[1].legBAddRatios, [0.2, 0.25, 0.3, 0.25]);
  assert.equal(switchedBackAuto.manualFixed.fixedLossStepPct, 4.5);

  // 14D: sevenNodeCycle 支持 4 轮独立 legBAddRatios（节点 2/4/6/8）
  const mappedManual = buildSevenNodeParamsFromTier(manualAtExtremeAmp);
  const cfgWith4B = {
    ...DEFAULT_STAIRCASE_CONFIG,
    baseAmountU: 100,
    stepLossRatio: mappedManual.stepLossRatio,
    legBLossMultiplier: mappedManual.legBLossMultiplier,
    maxCutHedgeSteps: mappedManual.maxCutHedgeSteps,
    cutRatio: mappedManual.cutRatio,
    hedgeOpenRatio: mappedManual.hedgeOpenRatio,
    legBAddRatio: mappedManual.legBAddRatio,
    legBAddRatios: mappedManual.legBAddRatios,
    longNodeThresholds: mappedManual.longNodeThresholds,
    shortNodeThresholds: mappedManual.shortNodeThresholds,
  };
  let s14 = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  // N1: -4.5% -> 砍20U(剩80U), 对冲30U
  s14 = runStaircaseTick(s14, 95.5, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 1);
  assert.equal(s14.legA.amountU, 80);
  assert.equal(s14.hedge.amountU, 30);
  // N2: -7.2% -> 原B第1轮 15U
  s14 = runStaircaseTick(s14, 92.8, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 2);
  assert.equal(s14.legB.amountU, 15);
  // N3: -9.0% -> 砍20U(剩60U), 对冲30U(累计60U)
  s14 = runStaircaseTick(s14, 91.0, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 3);
  assert.equal(s14.legA.amountU, 60);
  assert.equal(s14.hedge.amountU, 60);
  // N4: -11.7% (4.5 + 7.2) -> 原B第2轮 +25U (累计40U)
  s14 = runStaircaseTick(s14, 88.3, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 4);
  assert.equal(s14.legB.amountU, 40);
  // N5: -13.5% -> 砍20U(剩40U), 对冲30U(累计90U)
  s14 = runStaircaseTick(s14, 86.5, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 5);
  assert.equal(s14.legA.amountU, 40);
  assert.equal(s14.hedge.amountU, 90);
  // N6: -16.2% (9.0 + 7.2) -> 原B第3轮 +30U (累计70U)
  s14 = runStaircaseTick(s14, 83.8, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 6);
  assert.equal(s14.legB.amountU, 70);
  // N7: -18.0% -> 原A归零, 对冲30U(累计120U)
  s14 = runStaircaseTick(s14, 82.0, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 7);
  assert.equal(s14.legA.amountU, 0);
  assert.equal(s14.hedge.amountU, 120);
  // N8: -20.7% -> 原B第4轮 +20U (累计90U), 进入 FULL_B_9_6_LOOP
  s14 = runStaircaseTick(s14, 79.3, cfgWith4B).nextState;
  assert.equal(s14.currentNode, 8);
  assert.equal(s14.legB.amountU, 90);
  assert.equal(s14.phase, 'FULL_B_9_6_LOOP');

  // 14E: MarketSimulator 在 FIXED_MANUAL 模式下不被旧 staircaseNodeTriggerStartPct 覆盖
  const hadWin14 = 'window' in globalThis;
  const prevWin14 = (globalThis as { window?: unknown }).window;
  const hadLs14 = 'localStorage' in globalThis;
  const prevLs14 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs14 = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockLs14, speechSynthesis: null },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLs14,
    configurable: true,
    writable: true,
  });
  try {
    const { MarketSimulator } = await import('../services/marketSimulator');
    const manualSimSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      profit: { ...DEFAULT_SETTINGS.profit, enabled: false },
      hedging: { ...DEFAULT_SETTINGS.hedging, enabled: false },
      stopLoss: {
        ...DEFAULT_SETTINGS.stopLoss,
        hedgeProfitClear: false,
        callbackProfitClear: false,
        amputationEnabled: false,
        staircaseAntiLiqEnabled: true,
        staircaseMaxRounds: 3,
        // 故意设置旧字段为 2%，而 manualFixed 设为 5%，验证不会被旧字段覆盖
        staircaseNodeTriggerStartPct: 2,
        staircaseFourTierConfig: normalizeFourTierVolatilityConfig({
          ...DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
          mode: 'FIXED_MANUAL',
          manualFixed: {
            fixedLossStepPct: 5,
            fixedLegBTriggerMultiplier: 1.8,
            fixedCutRatioOfInitial: 0.2,
            fixedHedgeOpenRatioOfInitial: 0.3,
            fixedLegBAddRatiosOfInitial: [0.15, 0.25, 0.25, 0.25],
          },
        }),
      },
      system: {
        ...DEFAULT_SETTINGS.system,
        realTrading: false,
        okxSimulated: false,
        voiceBroadcast: false,
      },
    };
    const ethPos: Position = {
      symbol: 'ETH',
      side: PositionSide.LONG,
      amount: 1,
      initialAmount: 1,
      entryPrice: 100,
      markPrice: 100,
      liquidationPrice: 50,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'ETH_MAIN_MANUAL',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
    };
    const sim14 = new MarketSimulator(
      { marginBalance: 1000, totalBalance: 1000, totalUnrealizedPnL: 0, availableBalance: 900, marginRatio: 0, maintenanceMargin: 0 } as any,
      [ethPos],
      manualSimSettings,
      () => {},
      [],
      [],
      []
    );
    (sim14 as any).bootTime = 0;

    // 跌幅 3% < 固定步长 5%，不得提前触发（证明未被旧 staircaseNodeTriggerStartPct=2% 覆盖）
    sim14.updateRealPrices({ ETH: 97 });
    sim14.tick(true);
    assert.equal(sim14.staircaseSimBridge.getSymbolState('ETH')?.sevenNodeState?.currentNode ?? 0, 0);

    // 跌幅 5% === 固定步长 5%，应触发节点 1：砍 20U（剩 80U）+ 开对冲 30U
    sim14.updateRealPrices({ ETH: 95 });
    sim14.tick(true);
    const ethState = sim14.staircaseSimBridge.getSymbolState('ETH');
    assert.equal(ethState?.sevenNodeState?.currentNode, 1);
    assert.equal(ethState?.resolvedVolatilityTier?.mode, 'FIXED_MANUAL');
    const ethLegA = sim14.getPositions().find((p) => p.symbol === 'ETH' && p.side === PositionSide.LONG);
    const ethHedge = sim14.getPositions().find((p) => p.symbol === 'ETH' && p.side === PositionSide.SHORT);
    assert.ok(ethLegA && Math.abs((ethLegA.cost_usdt || 0) - 80) < 0.2, `固定砍20%后原A应剩80U，实际=${ethLegA?.cost_usdt}`);
    const ethHedgeNotional = ethHedge ? (ethHedge.cost_usdt || ethHedge.amount * ethHedge.entryPrice) : 0;
    assert.ok(ethHedge && Math.abs(ethHedgeNotional - 30) < 0.2, `固定对冲30%应开30U，实际=${ethHedgeNotional}`);
  } finally {
    if (hadWin14) {
      Object.defineProperty(globalThis, 'window', { value: prevWin14, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs14) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs14, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }

  console.log('✅ 测试 14 通过：AUTO_TIER / FIXED_MANUAL 切换保留、自定义区间/根数、3轮原B比例与联调全部通过');

  // =========================================================================
  // 测试 15: 实盘通路修复回归（平仓 quantity、跳节点 OPEN_B+ADD_B 放行、实盘 tradeLogs 分级与 STR_ 去重）
  // =========================================================================
  const hadWin15 = 'window' in globalThis;
  const prevWin15 = (globalThis as { window?: unknown }).window;
  const hadLs15 = 'localStorage' in globalThis;
  const prevLs15 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs15 = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockLs15, speechSynthesis: null },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLs15,
    configurable: true,
    writable: true,
  });
  try {
    const bridgeLive = new StaircaseSimBridge({
      getKlines1h: () => Array.from({ length: 12 }, () => ({ high: 101, low: 100 })),
      persistToStorage: false,
    });
    const recordedLiveReqs: Array<{
      purpose: string;
      action: string;
      side: PositionSide;
      quantity?: number;
      amountUsdt?: number;
    }> = [];
    const recordedLiveLogs: Array<{ purpose: string; orderId?: string; nodeTriggered?: number }> = [];
    let livePositions: Position[] = [
      {
        symbol: 'IDUSDT',
        side: PositionSide.LONG,
        amount: 10,
        initialAmount: 10,
        entryPrice: 100,
        markPrice: 100,
        liquidationPrice: 50,
        unrealizedPnL: 0,
        unrealizedPnLPercentage: 0,
        entryId: 'ID_LIVE_MAIN',
        entryTime: 1000,
        cost_usdt: 1000,
        leverage: 20,
        exchange: 'BINANCE',
      },
    ];
    let liveOrderSeq = 5000;
    let currentMockMarkPrice = 100;
    const execLiveMock = async (req: {
      symbol: string;
      exchange: 'BINANCE' | 'OKX';
      side: PositionSide;
      action: 'OPEN' | 'CLOSE';
      quantity?: number;
      amountUsdt?: number;
      leverage: number;
      purpose: string;
      reason: string;
    }) => {
      recordedLiveReqs.push({
        purpose: req.purpose,
        action: req.action,
        side: req.side,
        quantity: req.quantity,
        amountUsdt: req.amountUsdt,
      });
      const orderId = String(++liveOrderSeq);
      const px = currentMockMarkPrice;
      const qty = req.quantity && req.quantity > 0 ? req.quantity : (req.amountUsdt || 0) / px;
      if (req.action === 'CLOSE') {
        const idx = livePositions.findIndex((p) => p.side === req.side);
        if (idx >= 0) {
          livePositions[idx].amount = Math.max(0, livePositions[idx].amount - qty);
          livePositions[idx].cost_usdt = livePositions[idx].amount * livePositions[idx].entryPrice;
          if (livePositions[idx].amount <= 1e-6) {
            livePositions.splice(idx, 1);
          }
        }
      } else {
        const existing = livePositions.find((p) => p.side === req.side);
        if (existing) {
          const newTotal = existing.amount + qty;
          existing.entryPrice = (existing.amount * existing.entryPrice + qty * px) / newTotal;
          existing.amount = newTotal;
          existing.cost_usdt = (existing.cost_usdt || 0) + (req.amountUsdt || qty * px);
        } else {
          livePositions.push({
            symbol: 'IDUSDT',
            side: req.side,
            amount: qty,
            initialAmount: qty,
            entryPrice: px,
            markPrice: px,
            liquidationPrice: 150,
            unrealizedPnL: 0,
            unrealizedPnLPercentage: 0,
            entryId: `LIVE_${req.side}_${orderId}`,
            entryTime: Date.now(),
            cost_usdt: req.amountUsdt || qty * px,
            leverage: 20,
            exchange: 'BINANCE',
          });
        }
      }
      return {
        success: true,
        filledQty: qty,
        avgPrice: px,
        filledAmountU: req.amountUsdt || qty * px,
        orderId,
      };
    };

    const liveFourTier = normalizeFourTierVolatilityConfig({
      ...DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
      mode: 'FIXED_MANUAL',
      manualFixed: {
        fixedLossStepPct: 4,
        fixedLegBTriggerMultiplier: 1.8,
        fixedCutRatioOfInitial: 0.25,
        fixedHedgeOpenRatioOfInitial: 0.25,
        fixedLegBAddRatiosOfInitial: [0.25, 0.25, 0.5],
      },
    });

    // Tick 0: init
    await bridgeLive.stepLiveSymbol({
      symbol: 'IDUSDT',
      sameSymbolPositions: livePositions,
      markPrice: 100,
      exchange: 'BINANCE',
      leverage: 20,
      maxRounds: 2,
      slotTotalAmountU: 1000,
      fourTierVolatilityConfig: liveFourTier,
      enabled: true,
      now: 1000,
      executeOrder: execLiveMock,
      onLiveTradeLog: (e) => recordedLiveLogs.push({ purpose: e.purpose, orderId: e.orderId, nodeTriggered: e.nodeTriggered }),
    });

    // Tick 1: 急跌至 88 (-12% 同时跨节点 1,2,3,4,5) -> 同一 Tick 内必须发出 OPEN_B 和 ADD_B
    currentMockMarkPrice = 88;
    livePositions.forEach((p) => { p.markPrice = 88; });
    await bridgeLive.stepLiveSymbol({
      symbol: 'IDUSDT',
      sameSymbolPositions: livePositions,
      markPrice: 88,
      exchange: 'BINANCE',
      leverage: 20,
      maxRounds: 2,
      slotTotalAmountU: 1000,
      fourTierVolatilityConfig: liveFourTier,
      enabled: true,
      now: 2000,
      executeOrder: execLiveMock,
      onLiveTradeLog: (e) => recordedLiveLogs.push({ purpose: e.purpose, orderId: e.orderId, nodeTriggered: e.nodeTriggered }),
    });
    assert.ok(recordedLiveReqs.some((r) => r.purpose === 'OPEN_B'), '急跌跳节点必须触发 OPEN_B');
    assert.ok(recordedLiveReqs.some((r) => r.purpose === 'ADD_B'), '急跌跳节点同一 tick 必须继续触发 ADD_B');
    assert.ok(recordedLiveLogs.some((l) => l.purpose === 'CUT_A') && recordedLiveLogs.some((l) => l.purpose === 'OPEN_HEDGE'));
    assert.ok(recordedLiveLogs.some((l) => l.purpose === 'OPEN_B') && recordedLiveLogs.some((l) => l.purpose === 'ADD_B'));

    // Tick 2: 回调回升至 100.5（触发节点 5 等量回调至原A开仓价解套平对冲 CLOSE_HEDGE）-> 验证 CLOSE_HEDGE 必须携带非空 >0 quantity
    currentMockMarkPrice = 100.5;
    livePositions.forEach((p) => { p.markPrice = 100.5; });
    await bridgeLive.stepLiveSymbol({
      symbol: 'IDUSDT',
      sameSymbolPositions: livePositions,
      markPrice: 100.5,
      exchange: 'BINANCE',
      leverage: 20,
      maxRounds: 2,
      slotTotalAmountU: 1000,
      fourTierVolatilityConfig: liveFourTier,
      enabled: true,
      now: 3000,
      executeOrder: execLiveMock,
      onLiveTradeLog: (e) => recordedLiveLogs.push({ purpose: e.purpose, orderId: e.orderId, nodeTriggered: e.nodeTriggered }),
    });
    const unwindCloseHedgeReq = recordedLiveReqs.find((r) => r.purpose === 'CLOSE_HEDGE');
    assert.ok(unwindCloseHedgeReq && typeof unwindCloseHedgeReq.quantity === 'number' && unwindCloseHedgeReq.quantity > 0, '实盘 CLOSE_HEDGE 解套平仓必须携带正数 quantity');
    assert.ok(recordedLiveLogs.some((l) => l.purpose === 'CLOSE_HEDGE'), 'CLOSE_HEDGE 成功必须写入 onLiveTradeLog');

    // Tick 3~: 基于解套后新原A开仓价继续下跌穿过 8 节点 (-19.2%)，再深跌至 -28%（冲高对冲峰值）并回升至 -25% -> 触发 8 节点后全平重开 (CLOSE_MAIN & CLOSE_HEDGE)
    const entryAfterUnwind = Number(bridgeLive.getSymbolState('IDUSDT')?.sevenNodeState?.legA.entryPrice || livePositions[0]?.entryPrice || 94);
    const round2Factors = [0.96, 0.928, 0.92, 0.888, 0.88, 0.848, 0.84, 0.808, 0.72, 0.75];
    for (let idx = 0; idx < round2Factors.length; idx++) {
      const p = Math.round(entryAfterUnwind * round2Factors[idx] * 100) / 100;
      currentMockMarkPrice = p;
      livePositions.forEach((pos) => { pos.markPrice = p; });
      await bridgeLive.stepLiveSymbol({
        symbol: 'IDUSDT',
        sameSymbolPositions: livePositions,
        markPrice: p,
        exchange: 'BINANCE',
        leverage: 20,
        maxRounds: 2,
        slotTotalAmountU: 1000,
        fourTierVolatilityConfig: liveFourTier,
        enabled: true,
        now: 10000 + idx * 10000,
        executeOrder: execLiveMock,
        onLiveTradeLog: (e) => recordedLiveLogs.push({ purpose: e.purpose, orderId: e.orderId, nodeTriggered: e.nodeTriggered }),
      });
    }
    const closeMainReq = recordedLiveReqs.find((r) => r.purpose === 'CLOSE_MAIN');
    assert.ok(closeMainReq && typeof closeMainReq.quantity === 'number' && closeMainReq.quantity > 0, '实盘 CLOSE_MAIN 节点7全平必须携带正数 quantity');
    assert.ok(recordedLiveLogs.some((l) => l.purpose === 'CLOSE_MAIN'), 'CLOSE_MAIN 成功必须写入 onLiveTradeLog');
    assert.ok(recordedLiveLogs.some((l) => l.purpose === 'REOPEN_A'), 'REOPEN_A 成功必须写入 onLiveTradeLog');

    // 验证节点 7 全平 CLOSE_MAIN & CLOSE_HEDGE 携带非空 quantity + MarketSimulator 实盘流水记录 & STR_ 去重
    const { MarketSimulator } = await import('../services/marketSimulator');
    const liveSimSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      profit: { ...DEFAULT_SETTINGS.profit, enabled: false },
      hedging: { ...DEFAULT_SETTINGS.hedging, enabled: false },
      stopLoss: {
        ...DEFAULT_SETTINGS.stopLoss,
        staircaseAntiLiqEnabled: true,
        staircaseFourTierConfig: liveFourTier,
      },
      system: { ...DEFAULT_SETTINGS.system, realTrading: true, voiceBroadcast: false },
    };
    const simLive = new MarketSimulator(
      { marginBalance: 5000, totalBalance: 5000, totalUnrealizedPnL: 0, availableBalance: 4000, marginRatio: 0, maintenanceMargin: 0 } as any,
      [
        {
          symbol: 'ID',
          side: PositionSide.LONG,
          amount: 10,
          initialAmount: 10,
          entryPrice: 100,
          markPrice: 100,
          liquidationPrice: 50,
          unrealizedPnL: 0,
          unrealizedPnLPercentage: 0,
          entryId: 'ID_REAL_MAIN',
          entryTime: 1000,
          cost_usdt: 1000,
          leverage: 20,
          exchange: 'BINANCE',
        },
      ],
      liveSimSettings,
      () => {},
      [],
      [],
      []
    );
    (simLive as any).bootTime = 0;

    // 测试 handleInstantBinanceTrade 对 STR_ 前缀订单不生成通用“手机APP/外部/系统”开仓日志，而 recordLiveStaircaseTradeLog 写入精准角色
    simLive.handleInstantBinanceTrade({
      symbol: 'IDUSDT',
      side: 'SELL',
      positionSide: 'SHORT',
      action: 'OPEN',
      cumFilledQty: 2.6,
      avgPrice: 96,
      price: 96,
      orderStatus: 'FILLED',
      orderId: '991001',
      clientOrderId: 'STR_ID_abc_xyz',
      tradeTime: Date.now(),
    });
    assert.equal(simLive.tradeLogs.filter((l) => l.binance_order_id === '991001').length, 0, 'STR_ 前缀 WS 回报不得生成通用手机APP开仓日志');

    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'OPEN_HEDGE',
      side: PositionSide.SHORT,
      action: 'OPEN',
      nodeTriggered: 1,
      filledQty: 2.6,
      avgPrice: 96,
      filledAmountU: 249.6,
      orderId: '991001',
      reason: '阶梯防爆7节点实盘节点1开/加对冲',
      mainEntryIdHint: 'ID_REAL_MAIN',
    });
    // 二次同 orderId 触发应去重不新增
    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'OPEN_HEDGE',
      side: PositionSide.SHORT,
      action: 'OPEN',
      nodeTriggered: 1,
      filledQty: 2.6,
      avgPrice: 96,
      filledAmountU: 249.6,
      orderId: '991001',
      reason: '阶梯防爆7节点实盘节点1开/加对冲',
      mainEntryIdHint: 'ID_REAL_MAIN',
    });
    const hedgeOpenLogs = simLive.tradeLogs.filter((l) => l.binance_order_id === '991001');
    assert.equal(hedgeOpenLogs.length, 1, '同 orderId 不得重复插入交易流水');
    assert.equal(hedgeOpenLogs[0].log_role, 'HEDGE_OPEN');
    assert.equal(hedgeOpenLogs[0].is_hedge, true);

    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'OPEN_HEDGE',
      side: PositionSide.SHORT,
      action: 'OPEN',
      nodeTriggered: 3,
      filledQty: 2.7,
      avgPrice: 92,
      filledAmountU: 248.4,
      orderId: '991003',
      reason: '阶梯防爆7节点实盘节点3开/加对冲',
      mainEntryIdHint: 'ID_REAL_MAIN',
    });
    const hedgeRefillLog = simLive.tradeLogs.find((l) => l.binance_order_id === '991003');
    assert.equal(hedgeRefillLog?.log_role, 'PROCESS_REFILL');
    assert.equal(hedgeRefillLog?.is_hedge, true);

    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'CUT_A',
      side: PositionSide.LONG,
      action: 'CLOSE',
      nodeTriggered: 1,
      filledQty: 2.5,
      avgPrice: 96,
      filledAmountU: 240,
      orderId: '991002',
      reason: '阶梯防爆7节点实盘节点1砍仓原A',
      entryPriceHint: 100,
      mainEntryIdHint: 'ID_REAL_MAIN',
    });
    const cutLog = simLive.tradeLogs.find((l) => l.binance_order_id === '991002');
    assert.equal(cutLog?.log_role, 'PROCESS_CUT');
    assert.equal(cutLog?.status, 'CLOSED');

    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'CLOSE_MAIN',
      side: PositionSide.LONG,
      action: 'CLOSE',
      nodeTriggered: 7,
      filledQty: 10,
      avgPrice: 72,
      filledAmountU: 720,
      orderId: '991007',
      reason: '阶梯防爆7节点实盘全平主仓',
      entryPriceHint: 90,
      mainEntryIdHint: 'ID_REAL_MAIN',
    });
    assert.equal(simLive.tradeLogs.find((l) => l.binance_order_id === '991007')?.log_role, 'MAIN_CLOSE');

    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'CLOSE_HEDGE',
      side: PositionSide.SHORT,
      action: 'CLOSE',
      nodeTriggered: 7,
      filledQty: 10,
      avgPrice: 72,
      filledAmountU: 720,
      orderId: '991008',
      reason: '阶梯防爆7节点实盘全平对冲',
      entryPriceHint: 92,
      mainEntryIdHint: 'ID_REAL_MAIN',
    });
    assert.equal(simLive.tradeLogs.find((l) => l.binance_order_id === '991008')?.log_role, 'HEDGE_CLOSE');

    (simLive as any).recordLiveStaircaseTradeLog({
      symbol: 'ID',
      exchange: 'BINANCE',
      purpose: 'REOPEN_A',
      side: PositionSide.LONG,
      action: 'OPEN',
      nodeTriggered: 7,
      filledQty: 13.88,
      avgPrice: 72,
      filledAmountU: 1000,
      orderId: '991009',
      reason: '阶梯防爆7节点实盘全平重开原A',
    });
    const reopenLog = simLive.tradeLogs.find((l) => l.binance_order_id === '991009');
    assert.equal(reopenLog?.log_role, 'MAIN_OPEN');
    assert.equal(reopenLog?.is_reopened, true);
  } finally {
    if (hadWin15) {
      Object.defineProperty(globalThis, 'window', { value: prevWin15, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs15) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs15, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
  console.log('✅ 测试 15 通过：实盘平仓 quantity、跳节点 OPEN_B+ADD_B 放行、实盘 tradeLogs 分级与 STR_ 去重全部通过');

  // ------------------------------------------------------------------
  // 16. 纯两仓阶梯对冲模式（disableLegB: true）四档闭环全路径验证
  // ------------------------------------------------------------------
  console.log('\n[测试 16] 纯两仓模式（关闭原仓位B）：四档纯价格盈亏%规则、缓冲阈值隔离、多空第2档对称、第3档防跳空兜底与第4档闭环验证...');
  assert.equal(DEFAULT_SETTINGS.stopLoss.staircaseProfitBufferPct, 5, '三仓模式默认缓冲阈值必须保持 5%');
  assert.equal(DEFAULT_SETTINGS.stopLoss.staircaseTwoLegProfitBufferPct, 1, '纯两仓第1档默认缓冲阈值必须为 1%');
  assert.equal(DEFAULT_SETTINGS.stopLoss.staircaseTwoLegTier3RemainPct, 0.5, '纯两仓第3档对冲剩余盈利阈值默认必须为 0.5%');

  const twoLegCfg = {
    ...DEFAULT_STAIRCASE_CONFIG,
    disableLegB: true,
    baseAmountU: 100,
    profitBufferRatio: 0.05,
    twoLegProfitBufferRatio: 0.01,
    twoLegTier3RemainProfitRatio: 0.005,
    hedgeProfitTargetRatio: 0.06,
    hedgeDrawdownRatioForFullClear: 0.02,
    stepLossRatio: 0.04,
    legBLossMultiplier: 1.8,
    longNodeThresholds: [-0.04, -0.072, -0.08, -0.112, -0.12, -0.152, -0.16, -0.192],
    shortNodeThresholds: [0.04, 0.072, 0.08, 0.112, 0.12, 0.152, 0.16, 0.192],
  };

  // 16A: 急跌至 88（跨过节点 1/2/3/4/5），原 B 必须始终为 0，仅执行 1/3/5
  let tl = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  const tlJump = runStaircaseTick(tl, 88, twoLegCfg);
  assert.equal(tlJump.nextState.currentNode, 5);
  assert.equal(tlJump.nextState.cutHedgeStepCount, 3);
  assert.equal(tlJump.nextState.legB.amountU, 0, '纯两仓模式严禁开启原仓位B');
  assert.ok(!tlJump.actions.includes('OPEN_B_SUBLEDGER') && !tlJump.actions.includes('ADD_TO_B_SUBLEDGER'));
  assert.equal(tlJump.nextState.legA.amountU, 25);
  assert.equal(tlJump.nextState.hedge.amountU, 75);

  // 16B: 第 1 档（A > 对冲）：按仓位权重加权后的净收益率 % >= 缓冲阈值（默认 1%，可调）
  let tlTier1 = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  tlTier1 = runStaircaseTick(tlTier1, 96, twoLegCfg).nextState; // node 1: A=75U@100, H=25U@96
  assert.equal(tlTier1.currentNode, 1);
  assert.equal(tlTier1.cutHedgeStepCount, 1);
  // 价回 103.5：权重净收益率 = 0.75*3.5% + 0.25*(-7.8125%) = +0.672% < 1% -> HOLD
  assert.equal(stepStaircaseCycle(tlTier1, 103.5, twoLegCfg).action, 'HOLD');
  // 价回 104.2：权重净收益率 = 0.75*4.2% + 0.25*(-8.5417%) = +1.015% >= 1% -> 平对冲、补 A 至 100U、恢复 NORMAL
  const tlTier1Unwind = stepStaircaseCycle(tlTier1, 104.2, twoLegCfg);
  assert.equal(tlTier1Unwind.action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(tlTier1Unwind.nextState.hedge.amountU, 0);
  assert.equal(tlTier1Unwind.nextState.legA.amountU, 100);
  assert.equal(tlTier1Unwind.nextState.legA.tag, 'NORMAL');
  assert.equal(tlTier1Unwind.orders.restoreLegAU, 25);
  // 可调缓冲阈值验证（调高至 2% 时，104.2 必须继续 HOLD，106.5 时净收益率 ≈ +2.14% >= 2% 才触发）
  const customBufCfg = { ...twoLegCfg, twoLegProfitBufferRatio: 0.02 };
  assert.equal(stepStaircaseCycle(tlTier1, 104.2, customBufCfg).action, 'HOLD');
  assert.equal(stepStaircaseCycle(tlTier1, 106.5, customBufCfg).action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');

  // 16C: 第 2 档（A = 对冲，以第 2 节点砍原仓+加对冲仓次数判定）：做多与做空对称均要求 A 纯价格盈亏% >= 0%
  let tlTier2Long = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  tlTier2Long = runStaircaseTick(tlTier2Long, 96, twoLegCfg).nextState; // cut 1
  tlTier2Long = runStaircaseTick(tlTier2Long, 92, twoLegCfg).nextState; // cut 2 -> node 3
  assert.equal(tlTier2Long.cutHedgeStepCount, 2);
  assert.equal(stepStaircaseCycle(tlTier2Long, 99.9, twoLegCfg).action, 'HOLD');
  const tlTier2LongUnwind = stepStaircaseCycle(tlTier2Long, 100, twoLegCfg);
  assert.equal(tlTier2LongUnwind.action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(tlTier2LongUnwind.nextState.legA.amountU, 100);
  assert.equal(tlTier2LongUnwind.nextState.hedge.amountU, 0);
  assert.equal(tlTier2LongUnwind.nextState.legA.tag, 'NORMAL');

  // 做空节点 3：币价上涨使 H 币数 < A 币数，但因 cutHedgeStepCount === 2 仍必须进入第 2 档（A 盈亏% >= 0%）
  let tlTier2Short = createInitialSevenNodeState({ side: 'SHORT', baseAmountU: 100, entryPrice: 100 });
  tlTier2Short = runStaircaseTick(tlTier2Short, 104, twoLegCfg).nextState; // cut 1
  tlTier2Short = runStaircaseTick(tlTier2Short, 108, twoLegCfg).nextState; // cut 2 -> node 3
  assert.equal(tlTier2Short.cutHedgeStepCount, 2);
  assert.ok(tlTier2Short.legA.qty > tlTier2Short.hedge.qty, '做空节点3币数A>H，但第2档必须按第2节点次数判定');
  assert.equal(stepStaircaseCycle(tlTier2Short, 100.5, twoLegCfg).action, 'HOLD');
  const tlTier2ShortUnwind = stepStaircaseCycle(tlTier2Short, 100, twoLegCfg);
  assert.equal(tlTier2ShortUnwind.action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(tlTier2ShortUnwind.nextState.legA.amountU, 100);
  assert.equal(tlTier2ShortUnwind.nextState.legA.tag, 'NORMAL');

  // 16D: 第 3 档（A < 对冲，节点 5）：回落至剩余阈值（默认 0.5%，可调）及 <=0% / [-0.2%, +0.2%] 防跳空兜底
  let tlTier3 = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  tlTier3 = runStaircaseTick(tlTier3, 96, twoLegCfg).nextState;
  tlTier3 = runStaircaseTick(tlTier3, 92, twoLegCfg).nextState;
  tlTier3 = runStaircaseTick(tlTier3, 88, twoLegCfg).nextState; // node 5: A=25, H=75 @ avg ~91.889
  assert.equal(tlTier3.currentNode, 5);
  assert.equal(tlTier3.cutHedgeStepCount, 3);
  // H avg ≈ 91.889; 价回 91.0 -> H 浮盈 ≈ +0.97% > 0.5% -> HOLD
  assert.equal(stepStaircaseCycle(tlTier3, 91.0, twoLegCfg).action, 'HOLD');
  // 价回 91.45 -> H 浮盈 ≈ +0.48% <= 0.5% -> 触发第 3 档平对冲补 A
  const tlTier3Unwind = stepStaircaseCycle(tlTier3, 91.45, twoLegCfg);
  assert.equal(tlTier3Unwind.action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(tlTier3Unwind.nextState.legA.amountU, 100);
  assert.equal(tlTier3Unwind.nextState.hedge.amountU, 0);
  assert.equal(tlTier3Unwind.nextState.legA.tag, 'NORMAL');

  // 第 3 档急涨跳空兜底验证：1) 跳进 [-0.2%, +0.2%]（即使剩余阈值设为 0.01%） 2) 跳穿 <= 0%
  const strictTier3Cfg = { ...twoLegCfg, twoLegTier3RemainProfitRatio: 0.0001 };
  const tlTier3PeakZero = JSON.parse(JSON.stringify(tlTier3)) as typeof tlTier3;
  tlTier3PeakZero.hedge.peakProfitU = 0;
  // 91.80 -> H 浮盈 ≈ +0.097% 落入 [-0.2%, +0.2%] 区间且向 A 利好 -> 兜底触发
  assert.equal(stepStaircaseCycle(tlTier3PeakZero, 91.80, strictTier3Cfg).action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  // 92.50 -> H 浮盈 ≈ -0.66% <= 0% -> 兜底触发
  assert.equal(stepStaircaseCycle(tlTier3PeakZero, 92.50, strictTier3Cfg).action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');

  // 16E: 第 4 档（A = 0，对冲 = 原始 A 量，节点 7）：
  // 1) 按“对冲盈利% + 对冲回调%”达标触发清仓对冲并重开等量 A
  let tlTier4 = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const px of [96, 92, 88, 84]) {
    tlTier4 = runStaircaseTick(tlTier4, px, twoLegCfg).nextState;
  }
  assert.equal(tlTier4.currentNode, 7);
  assert.equal(tlTier4.legA.amountU, 0);
  assert.equal(tlTier4.hedge.amountU, 100);
  // H avg ≈ 89.786；跌至 83.5 -> H 盈利 ≈ +7.0% >= 6%，未回调 -> HOLD
  const tlTier4Peak = stepStaircaseCycle(tlTier4, 83.5, twoLegCfg);
  assert.equal(tlTier4Peak.action, 'HOLD');
  assert.equal(tlTier4Peak.nextState.hedgeReachedProfitTarget, true);
  // 仅回调 1% (84.4, H盈利 ≈ +6.0%, 回调 ≈ 1% < 2%) -> HOLD
  assert.equal(stepStaircaseCycle(tlTier4Peak.nextState, 84.4, twoLegCfg).action, 'HOLD');
  // 回调 >= 2% (85.5, H盈利 ≈ +4.77%, 回调 ≈ 2.23% >= 2%) -> FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT
  const tlTier4Clear = stepStaircaseCycle(tlTier4Peak.nextState, 85.5, twoLegCfg);
  assert.equal(tlTier4Clear.action, 'FULL_CLEAR_AND_REOPEN_A_ON_HEDGE_PROFIT');
  assert.equal(tlTier4Clear.orders.reopenLegAU, 100);
  assert.equal(tlTier4Clear.nextState.legA.amountU, 100);

  // 2) 未达标前行情反转兜底：回原 A 开仓价 OR 对冲浮盈 <= 0%
  const tlTier4BounceOrig = stepStaircaseCycle(tlTier4, 100, twoLegCfg);
  assert.equal(tlTier4BounceOrig.action, 'UNWIND_HEDGE_AT_A_ENTRY_AND_RESTORE');
  assert.equal(tlTier4BounceOrig.orders.restoreLegAU, 100);
  assert.equal(tlTier4BounceOrig.nextState.legA.amountU, 100);

  // 价格从未达 6%，反转升至 90.0（H avg ≈ 89.786，H 纯价格浮盈 <= 0%）-> 兜底平对冲并开等量 A
  const tlTier4BounceBE = stepStaircaseCycle(tlTier4, 90.0, twoLegCfg);
  assert.equal(tlTier4BounceBE.action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(tlTier4BounceBE.orders.restoreLegAU, 100);
  assert.equal(tlTier4BounceBE.nextState.legA.amountU, 100);
  assert.equal(tlTier4BounceBE.nextState.legA.tag, 'NORMAL');

  console.log('✅ 测试 16 通过：纯两仓模式四档规则（权重净收益1%、第2节点A=对冲对称、0.5%+跳空兜底、第4档盈利+回调及反转兜底）全部验证通过');

  // ------------------------------------------------------------------
  // 17. 回归验证：模拟盘4次阶梯加对冲跨5分钟 verifyPositions 校对严禁回写首单均价 + B/A 日志均价同步
  // ------------------------------------------------------------------
  console.log('\n[测试 17] ANIME 实盘截图复现：4次阶梯加对冲加权均价同步与 verifyPositions 防回写回归...');
  const hadWin17 = 'window' in globalThis;
  const prevWin17 = (globalThis as { window?: unknown }).window;
  const hadLs17 = 'localStorage' in globalThis;
  const prevLs17 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs17 = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockLs17, speechSynthesis: null },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLs17,
    configurable: true,
    writable: true,
  });

  try {
    const { MarketSimulator } = await import('../services/marketSimulator');
    const animeSettings: AppSettings = {
      ...DEFAULT_SETTINGS,
      profit: { ...DEFAULT_SETTINGS.profit, enabled: false },
      hedging: { ...DEFAULT_SETTINGS.hedging, enabled: false },
      stopLoss: {
        ...DEFAULT_SETTINGS.stopLoss,
        hedgeProfitClear: false,
        callbackProfitClear: false,
        amputationEnabled: false,
        staircaseAntiLiqEnabled: true,
        staircaseDisableLegB: true,
        staircaseMaxRounds: 2,
        staircaseProfitBufferPct: 10,
        staircaseHedgeDrawdownPct: 4.5,
        staircaseFourTierConfig: normalizeFourTierVolatilityConfig({
          ...DEFAULT_FOUR_TIER_VOLATILITY_CONFIG,
          mode: 'FIXED_MANUAL',
          manualFixed: {
            fixedLossStepPct: 1,
            fixedLegBTriggerMultiplier: 1.8,
            fixedCutRatioOfInitial: 0.25,
            fixedHedgeOpenRatioOfInitial: 0.25,
            fixedLegBAddRatiosOfInitial: [0.25, 0.25, 0.5],
          },
        }),
      },
      system: {
        ...DEFAULT_SETTINGS.system,
        realTrading: false,
        okxSimulated: false,
        voiceBroadcast: false,
      },
    };

    const animeEntry = 0.0021095;
    const animeQty = 100 / animeEntry;
    const animeInitPos: Position = {
      symbol: 'ANIME',
      side: PositionSide.LONG,
      amount: animeQty,
      initialAmount: animeQty,
      entryPrice: animeEntry,
      markPrice: animeEntry,
      liquidationPrice: animeEntry * 0.5,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'ANIME_MAIN_17',
      entryTime: 1000,
      cost_usdt: 100,
      leverage: 20,
    };

    const sim17 = new MarketSimulator(
      { marginBalance: 1000, totalBalance: 1000, totalUnrealizedPnL: 0, availableBalance: 900, marginRatio: 0, maintenanceMargin: 0 } as any,
      [animeInitPos],
      animeSettings,
      () => {},
      [],
      [],
      []
    );
    (sim17 as any).bootTime = 0;

    // 17A: 按截图 4 笔真实价格推进节点 1/3/5/7
    const stepPrices = [0.002088, 0.0020655, 0.0020445, 0.002023];
    for (const px of stepPrices) {
      sim17.updateRealPrices({ ANIME: px });
      sim17.tick(true);
    }

    const expectedTotalQty = stepPrices.reduce((acc, px) => acc + 25 / px, 0);
    const expectedAvgEntry = 100 / expectedTotalQty;
    const hedgePos17 = sim17.getPositions().find((p) => p.symbol === 'ANIME' && p.side === PositionSide.SHORT);
    assert.ok(hedgePos17, '4次砍仓后必须持有 ANIME 空单对冲仓');
    assert.ok(
      Math.abs(hedgePos17.entryPrice - expectedAvgEntry) < 1e-8,
      `对冲真实加权均价应为 ${expectedAvgEntry.toFixed(8)}，实际 ${hedgePos17.entryPrice.toFixed(8)}`
    );
    assert.ok(
      Math.abs((hedgePos17.cost_usdt || 0) - 100) < 0.05,
      `对冲成本应为 ~100U，实际 ${hedgePos17.cost_usdt}`
    );

    const hedgeOpenLog17 = sim17.tradeLogs.find((l) => l.entry_id === hedgePos17.entryId && l.status === 'OPEN');
    assert.ok(hedgeOpenLog17, '必须存在对冲主开仓 OPEN 日志');
    assert.ok(
      Math.abs(hedgeOpenLog17.entry_price - expectedAvgEntry) < 1e-8,
      `对冲主开仓日志 entry_price 必须同步为加权均价 ${expectedAvgEntry.toFixed(8)}，实际 ${hedgeOpenLog17.entry_price.toFixed(8)}`
    );
    assert.ok(
      Math.abs((hedgeOpenLog17.cost_usdt || 0) - 100) < 0.05,
      `对冲主开仓日志 cost_usdt 必须同步为 ~100U，实际 ${hedgeOpenLog17.cost_usdt}`
    );

    // 17B: 模拟 5 分钟 verifyPositions 校对（并额外注入一份旧首单价日志），验证绝不会被覆盖回 0.002088
    const staleLogs = sim17.tradeLogs.map((l) =>
      l.entry_id === hedgePos17.entryId ? { ...l, entry_price: 0.002088 } : l
    );
    sim17.verifyPositions(staleLogs);
    sim17.verifyPosition(hedgePos17, staleLogs);
    const hedgeAfterVerify = sim17.getPositions().find((p) => p.entryId === hedgePos17.entryId);
    assert.ok(
      hedgeAfterVerify && Math.abs(hedgeAfterVerify.entryPrice - expectedAvgEntry) < 1e-8,
      `verifyPositions/verifyPosition 严禁将加权对冲均价回写为首单价 0.002088，实际 ${hedgeAfterVerify?.entryPrice}`
    );

    // 17C: 价格反弹至 0.0020285（真实盈利仅 +1.29U < 2.827U），绝不得提前误平仓
    sim17.updateRealPrices({ ANIME: 0.0020285 });
    sim17.tick(true);
    const stAfterBounce = sim17.staircaseSimBridge.getSymbolState('ANIME');
    assert.equal(stAfterBounce?.sevenNodeState?.currentNode, 7, '真实对冲盈利 +1.29U 未覆盖 2.57U 亏损时必须继续持有在节点7');
    assert.ok(
      sim17.getPositions().some((p) => p.entryId === hedgePos17.entryId),
      '真实对冲盈利未达标时严禁提前全平重建'
    );

    // 17D: 同步验证原仓位 B 加仓 & 合并/补足原 A 的主日志均价同步
    sim17.openPosition('TESTB', PositionSide.LONG, 25, 100);
    const posA = sim17.getPositions().find((p) => p.symbol === 'TESTB' && !p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX))!;
    assert.ok(posA, '测试 17D 必须先存在独立的原 A 仓位');

    const legBAdd1 = (sim17 as any).openOrAddLegBForSevenNode('TESTB', PositionSide.LONG, 25, 100, '原B开仓', 20, 'BINANCE');
    const legBAdd2 = (sim17 as any).openOrAddLegBForSevenNode('TESTB', PositionSide.LONG, 25, 90, '原B加仓', 20, 'BINANCE');
    assert.ok(legBAdd1 && legBAdd2);
    const posB = sim17.getPositions().find((p) => p.symbol === 'TESTB' && p.entryId.startsWith(SEVEN_NODE_LEG_B_PREFIX))!;
    const expectedBEntry = 50 / (25 / 100 + 25 / 90);
    const logB = sim17.tradeLogs.find((l) => l.entry_id === posB.entryId && l.status === 'OPEN')!;
    assert.ok(Math.abs(posB.entryPrice - expectedBEntry) < 1e-6);
    assert.ok(Math.abs(logB.entry_price - expectedBEntry) < 1e-6, '原B加仓必须同步更新主开仓日志 entry_price');
    assert.ok(Math.abs((logB.cost_usdt || 0) - 50) < 0.05, '原B加仓必须同步更新主开仓日志 cost_usdt');

    const mergedOk = (sim17 as any).mergeOrRestoreLegAForSevenNode('TESTB', PositionSide.LONG, posA, posB, 25, false, 95, '合并原B并补足');
    assert.equal(mergedOk, true);
    const mergedPosA = sim17.getPositions().find((p) => p.entryId === posA.entryId)!;
    const mergedLogA = (sim17 as any).findPrimaryOpenTradeLog(posA.entryId, 'TESTB', PositionSide.LONG);
    assert.ok(mergedLogA && Math.abs(mergedLogA.entry_price - mergedPosA.entryPrice) < 1e-6, '合并B与补足A必须同步更新原A主开仓日志 entry_price');
    assert.ok(mergedLogA && Math.abs((mergedLogA.cost_usdt || 0) - (mergedPosA.cost_usdt || 0)) < 0.05, '合并B与补足A必须同步更新原A主开仓日志 cost_usdt');

    console.log('✅ 测试 17 通过：ANIME 4次阶梯加对冲均价同步、verifyPositions 防回写、未达标不误平及 B/A 日志同步全部通过');
  } finally {
    if (hadWin17) {
      Object.defineProperty(globalThis, 'window', { value: prevWin17, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs17) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs17, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }

  // ------------------------------------------------------------------
  // 18. 实盘外部清仓自动清残留状态 & FIXED_MANUAL 空K线日志静默 + CUT_A 最小名义价值诊断退避
  // ------------------------------------------------------------------
  console.log('\n[测试 18] 外部/批量清仓自动清理残留状态、FIXED_MANUAL 日志与 CUT_A 最小下单量诊断...');
  const hadWin18 = 'window' in globalThis;
  const prevWin18 = (globalThis as { window?: unknown }).window;
  const hadLs18 = 'localStorage' in globalThis;
  const prevLs18 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs18 = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: mockLs18, speechSynthesis: null },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'localStorage', {
    value: mockLs18,
    configurable: true,
    writable: true,
  });

  try {
    // 18A: 实盘持仓在外部/批量清空时，reconcileActiveSymbols / setPositions / batchCloseAllPositions 自动清旧态，同时保护 liveInFlight
    const bridge18 = new StaircaseSimBridge({
      persistToStorage: true,
      getKlines1h: () => [],
    });
    const fixedManualCfg18 = normalizeFourTierVolatilityConfig({
      mode: 'FIXED_MANUAL',
      manualFixed: {
        fixedLossStepPct: 2,
        fixedLegBTriggerMultiplier: 1.8,
        fixedCutRatioOfInitial: 0.25,
        fixedHedgeOpenRatioOfInitial: 0.25,
        fixedLegBAddRatiosOfInitial: [0.25, 0.25, 0.5],
      },
    });

    const minNotionalLogs: string[] = [];
    let cutAttemptCount = 0;
    const magPos = [
      mkPos({ symbol: 'MAGMAUSDT', side: PositionSide.LONG, amount: 100, entryPrice: 0.1, markPrice: 0.097, cost_usdt: 10, entryId: 'real_MAGMA_1' }),
    ];

    // 初始化节点 0（空 1H K 线 + FIXED_MANUAL 不得打印误导性的 1档降级日志）
    await bridge18.stepLiveSymbol({
      symbol: 'MAGMAUSDT',
      sameSymbolPositions: magPos,
      markPrice: 0.1,
      exchange: 'BINANCE',
      leverage: 20,
      fourTierVolatilityConfig: fixedManualCfg18,
      enabled: true,
      now: 1000,
      executeOrder: async () => ({ success: true, filledQty: 0, avgPrice: 0, filledAmountU: 0 }),
      onLog: (_lvl, msg) => minNotionalLogs.push(msg),
    });
    assert.ok(
      !minNotionalLogs.some((m) => m.includes('1档（')),
      'FIXED_MANUAL 模式下空 1H K 线不得输出误导性的 1档降级提示'
    );

    // 跌破 -2% 触发节点 1 砍仓 2.5U，模拟交易所返回 -4164 最小名义价值报错
    const failMinRes = await bridge18.stepLiveSymbol({
      symbol: 'MAGMAUSDT',
      sameSymbolPositions: magPos,
      markPrice: 0.097,
      exchange: 'BINANCE',
      leverage: 20,
      fourTierVolatilityConfig: fixedManualCfg18,
      enabled: true,
      now: 2000,
      executeOrder: async () => {
        cutAttemptCount += 1;
        return {
          success: false,
          filledQty: 0,
          avgPrice: 0,
          filledAmountU: 0,
          error: "API Error (-4164): Order's notional must be no smaller than 5.0",
        };
      },
      onLog: (_lvl, msg) => minNotionalLogs.push(msg),
    });
    assert.equal(cutAttemptCount, 1);
    assert.equal(failMinRes?.state.sevenNodeState?.currentNode, 0, 'CUT_A 被最小下单量拒绝时不得推进节点');
    assert.ok(
      minNotionalLogs.some((m) => m.includes('低于交易所最小下单量/最小名义价值') && m.includes('已阻塞后续开对冲')),
      'CUT_A 因 MIN_NOTIONAL/-4164 失败时必须给出明确诊断提示'
    );

    // 10 秒内（< 30 秒退避窗口）严禁频繁重试同一笔必败单；31 秒后恢复尝试
    const suppressedRetry = await bridge18.stepLiveSymbol({
      symbol: 'MAGMAUSDT',
      sameSymbolPositions: magPos,
      markPrice: 0.097,
      exchange: 'BINANCE',
      leverage: 20,
      fourTierVolatilityConfig: fixedManualCfg18,
      enabled: true,
      now: 12000,
      executeOrder: async () => {
        cutAttemptCount += 1;
        return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: '-4164' };
      },
    });
    assert.equal(suppressedRetry, null, 'MIN_NOTIONAL 拒绝后 30 秒退避窗口内不得频繁重试');
    assert.equal(cutAttemptCount, 1);

    await bridge18.stepLiveSymbol({
      symbol: 'MAGMAUSDT',
      sameSymbolPositions: magPos,
      markPrice: 0.097,
      exchange: 'BINANCE',
      leverage: 20,
      fourTierVolatilityConfig: fixedManualCfg18,
      enabled: true,
      now: 33000,
      executeOrder: async () => {
        cutAttemptCount += 1;
        return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: '-4164' };
      },
    });
    assert.equal(cutAttemptCount, 2, '30 秒退避窗口结束后应允许再次尝试');

    // 18B: liveInFlight 保护 + 外部清空 setPositions([]) 自动清理 localStorage 残留状态
    const normMagKey = 'MAGMA';
    (bridge18 as unknown as { liveInFlight: Set<string> }).liveInFlight.add(normMagKey);
    const keptWhileInFlight = bridge18.reconcileActiveSymbols(new Set());
    assert.equal(keptWhileInFlight.length, 0, '在途平仓重建中的币种不得被误清');
    assert.ok(bridge18.getSymbolState('MAGMAUSDT') !== null);
    (bridge18 as unknown as { liveInFlight: Set<string> }).liveInFlight.delete(normMagKey);

    const clearedAfterClose = bridge18.reconcileActiveSymbols(new Set());
    assert.deepEqual(clearedAfterClose, [normMagKey]);
    assert.equal(bridge18.getSymbolState('MAGMAUSDT'), null);
    const savedRaw18 = mockLs18.getItem(STAIRCASE_SIM_STATE_STORAGE_KEY);
    assert.ok(!savedRaw18 || savedRaw18 === '{}', '清理空仓币种后必须同步清理 localStorage 状态');

    // MarketSimulator：
    // 1) 模拟盘中 removePositionLocally / batchCloseAllPositions 自动清理残留，重开同名币种从节点 0 起步
    const { MarketSimulator } = await import('../services/marketSimulator');
    const sim18Settings: AppSettings = {
      ...DEFAULT_SETTINGS,
      system: { ...DEFAULT_SETTINGS.system, realTrading: false },
      hedging: { ...DEFAULT_SETTINGS.hedging, enabled: false },
      profit: { ...DEFAULT_SETTINGS.profit, enabled: false, oEnabledMap: {} },
      stopLoss: {
        ...DEFAULT_SETTINGS.stopLoss,
        staircaseAntiLiqEnabled: true,
        staircaseFourTierConfig: fixedManualCfg18,
      },
    };
    const sim18 = new MarketSimulator(
      { marginBalance: 10000, totalBalance: 10000, totalUnrealizedPnL: 0, availableBalance: 10000, marginRatio: 0, maintenanceMargin: 0 } as any,
      [],
      sim18Settings,
      () => {},
      [],
      [],
      []
    );
    (sim18 as any).bootTime = 0;
    sim18.openPosition('MAGMA', PositionSide.LONG, 100, 1.0);
    sim18.updateRealPrices({ MAGMA: 0.97 });
    sim18.tick(true);
    assert.equal(sim18.staircaseSimBridge.getSymbolState('MAGMA')?.sevenNodeState?.currentNode, 1);

    sim18.removePositionLocally('MAGMA');
    assert.equal(sim18.staircaseSimBridge.getSymbolState('MAGMA'), null, 'removePositionLocally() 必须立即清理对应币种阶梯状态');

    // 清理旧态后同向新开仓，必须以全新节点 0 起步并正常进入节点 1 对冲，最后验证 batchCloseAllPositions() 清空残留
    sim18.updateRealPrices({ MAGMA: 0.5 });
    sim18.openPosition('MAGMA', PositionSide.LONG, 100, 0.5);
    sim18.updateRealPrices({ MAGMA: 0.49 }); // -2%
    sim18.tick(true);
    assert.equal(sim18.staircaseSimBridge.getSymbolState('MAGMA')?.sevenNodeState?.currentNode, 1, '清理旧态后同向新开仓必须正常进入节点 1 对冲');
    sim18.batchCloseAllPositions('测试全部平仓');
    assert.equal(sim18.staircaseSimBridge.getSymbolState('MAGMA'), null, 'batchCloseAllPositions() 必须清理所有阶梯残留状态');

    // 2) 实盘模式下，外部平仓（setPositions([]) 同步空仓）必须自动清理残留阶梯状态（含 localStorage）
    mockLs18.clear();
    const realSim18Settings: AppSettings = {
      ...sim18Settings,
      system: { ...sim18Settings.system, realTrading: true },
    };
    const realSim18 = new MarketSimulator(
      { marginBalance: 10000, totalBalance: 10000, totalUnrealizedPnL: 0, availableBalance: 10000, marginRatio: 0, maintenanceMargin: 0 } as any,
      [],
      realSim18Settings,
      () => {},
      [],
      [],
      []
    );
    (realSim18 as any).initialSyncCompleted = true;
    const agedTime = Date.now() - 60_000;
    realSim18.setPositions([
      {
        symbol: 'SOLUSDT',
        side: PositionSide.LONG,
        exchange: 'BINANCE',
        entryId: 'real_SOLUSDT_LONG_1',
        entryTime: agedTime,
        entryPrice: 100,
        markPrice: 97,
        amount: 10,
        initialAmount: 10,
        leverage: 20,
        unrealizedPnL: -30,
        unrealizedPnLPercentage: -3,
        isHedged: false,
        amputationCount: 0,
        refillCount: 0,
      } as any,
    ]);
    // 老化 entryTime 模拟已持仓超过 30 秒的实盘仓位，触发实盘节点 1 后模拟币安 App 外部全平
    for (const p of (realSim18 as any).positions) {
      p.entryTime = agedTime;
    }
    await realSim18.staircaseSimBridge.stepLiveSymbol({
      symbol: 'SOLUSDT',
      sameSymbolPositions: (realSim18 as any).positions,
      markPrice: 97,
      exchange: 'BINANCE',
      leverage: 20,
      fourTierVolatilityConfig: fixedManualCfg18,
      enabled: true,
      now: Date.now(),
      executeOrder: async ({ quantity }) => ({
        success: true,
        filledQty: quantity,
        avgPrice: 97,
        filledAmountU: quantity * 97,
      }),
    });
    assert.ok(realSim18.staircaseSimBridge.getSymbolState('SOL') !== null, '外部平仓前实盘币种应持有活跃阶梯状态');

    realSim18.setPositions([]);
    assert.equal(realSim18.getPositions().length, 0, '实盘同步空仓后内存持仓应为空');
    assert.equal(realSim18.staircaseSimBridge.getSymbolState('SOL'), null, '实盘 setPositions([]) 同步空仓后必须立即清除旧阶梯状态');

    console.log('✅ 测试 18 通过：外部/批量清仓自动清残留、FIXED_MANUAL 静默降级日志与 CUT_A 最小下单量诊断退避全部验证通过');
  } finally {
    if (hadWin18) {
      Object.defineProperty(globalThis, 'window', { value: prevWin18, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs18) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs18, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }

  // ------------------------------------------------------------------
  // 19. 终版方案专项回归：25/25/25/25 + 4轮砍冲上限 + A+B vs 对冲回调分流 + 9.6%双路径闭环 + 无条件复开
  // ------------------------------------------------------------------
  console.log('\n[测试 19] 终版方案专项验证：3.6/5.6/7.6/9.6% B补仓、取消第5次砍冲、A+B vs H分流、9.6%分支A/B、与无条件复开...');

  // 19A: getLegBTriggerLossPct 与 pure 决策函数验证
  assert.deepEqual(
    [1, 2, 3, 4].map((k) => Number(getLegBTriggerLossPct(k, DEFAULT_STAIRCASE_LOOP_CONFIG).toFixed(4))),
    [3.6, 5.6, 7.6, 9.6]
  );

  // 19B: A+B > H (节点3: A=50, B=25, H=50 -> 75 > 50) 回调时仅在原A开仓价平对冲，在 H 0% 不平
  const evalGtMid = evaluatePullbackHedgeClose(
    {
      legASize: 50,
      legAEntryPrice: 100,
      legARealizedLoss: -1.5,
      legBSize: 25,
      legBFilledCount: 1,
      hedgeSize: 50,
      hedgePnlPct: -1,
      hedgePeakPnlPct: 1,
      currentLossPct: 2,
      currentPrice: 98,
    },
    'LONG'
  );
  assert.equal(evalGtMid, null, 'A+B > H 未回原A开仓价 100 时不得提前平对冲');
  const evalGtEntry = evaluatePullbackHedgeClose(
    {
      legASize: 50,
      legAEntryPrice: 100,
      legARealizedLoss: -1.5,
      legBSize: 25,
      legBFilledCount: 1,
      hedgeSize: 50,
      hedgePnlPct: -3,
      hedgePeakPnlPct: 1,
      currentLossPct: 0,
      currentPrice: 100,
    },
    'LONG'
  );
  assert.equal(evalGtEntry?.type, 'CLOSE_HEDGE_AT_A_ENTRY');

  // 19C: A+B <= H (节点5: A=25, B=50, H=75 -> 75 <= 75) 回调至对冲盈亏 0% 即平对冲并补足原A至100U
  let s5Break = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const p of [98, 96.4, 96, 94.4, 94]) {
    s5Break = runStaircaseTick(s5Break, p).nextState;
  }
  assert.equal(s5Break.currentNode, 5);
  assert.equal(s5Break.legA.amountU + s5Break.legB.amountU, 75);
  assert.equal(s5Break.hedge.amountU, 75);
  // 对冲均价约为 95.972，回调至 95.0 时对冲仍在盈利 -> 持有
  assert.equal(runStaircaseTick(s5Break, 95.0).decisions[0].action, 'HOLD');
  // 回调至 96.0（对冲盈亏 <= 0% 保本线）-> 即使尚未回到 100 也立即平对冲、合并B、补足25U还原普通仓位
  const s5BreakRes = runStaircaseTick(s5Break, 96.0);
  assert.equal(s5BreakRes.decisions[0].action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(s5BreakRes.nextState.hedge.amountU, 0);
  assert.equal(s5BreakRes.nextState.legB.amountU, 0);
  assert.equal(s5BreakRes.nextState.legA.amountU, 100);
  assert.equal(s5BreakRes.nextState.legA.tag, 'NORMAL');

  // 19D: 9.6% 后走回调且 A+B <= H (A=0, B=100, H=100) 在对冲 0% 保本线平对冲并将 B 晋升为新原 A
  let s8Break = createInitialSevenNodeState({ side: 'LONG', baseAmountU: 100, entryPrice: 100 });
  for (const p of [98, 96.4, 96, 94.4, 94, 92.4, 92, 90.4]) {
    s8Break = runStaircaseTick(s8Break, p).nextState;
  }
  assert.equal(s8Break.phase, 'FULL_B_9_6_LOOP');
  // H 均价约 94.95，反弹至 95.0 时 H pnl <= 0% -> 平对冲，B(100U) 晋升为 PROMOTED_B_AS_A 普通原 A
  const s8BreakevenRes = runStaircaseTick(s8Break, 95.0);
  assert.equal(s8BreakevenRes.decisions[0].action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(s8BreakevenRes.nextState.phase, 'PROMOTED_B_AS_A');
  assert.equal(s8BreakevenRes.decisions[0].orders.promoteBToA, true);
  assert.equal(s8BreakevenRes.nextState.legA.amountU, 100);
  assert.equal(s8BreakevenRes.nextState.legA.tag, 'NORMAL');
  assert.equal(s8BreakevenRes.nextState.hedge.amountU, 0);

  // 19E: MarketSimulator 9.6% 分支 B 反转晋升主仓闭环 + maxRounds=3 默认上限校验
  const hadWin19 = 'window' in globalThis;
  const prevWin19 = (globalThis as { window?: unknown }).window;
  const hadLs19 = 'localStorage' in globalThis;
  const prevLs19 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs19 = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', { value: { localStorage: mockLs19, speechSynthesis: null }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: mockLs19, configurable: true, writable: true });
  try {
    assert.equal(DEFAULT_SETTINGS.stopLoss.staircaseMaxRounds, 3, '默认最大循环次数必须为 3');
    assert.equal(DEFAULT_SETTINGS.stopLoss.staircaseHedgeProfitTargetPct, 6, '默认对冲仓位盈利值必须为 6%');
    assert.equal(DEFAULT_SETTINGS.stopLoss.staircaseHedgeDrawdownPct, 2, '默认对冲仓位回调值必须为 2%');

    const { MarketSimulator } = await import('../services/marketSimulator');
    const sim19 = new MarketSimulator(
      { marginBalance: 5000, totalBalance: 5000, totalUnrealizedPnL: 0, availableBalance: 5000, marginRatio: 0, maintenanceMargin: 0 } as any,
      [],
      {
        ...DEFAULT_SETTINGS,
        profit: { ...DEFAULT_SETTINGS.profit, enabled: false },
        hedging: { ...DEFAULT_SETTINGS.hedging, enabled: false },
        stopLoss: {
          ...DEFAULT_SETTINGS.stopLoss,
          staircaseAntiLiqEnabled: true,
        },
        system: { ...DEFAULT_SETTINGS.system, realTrading: false, voiceBroadcast: false },
      },
      () => {},
      [],
      [],
      []
    );
    (sim19 as any).bootTime = 0;
    sim19.openPosition('DOT', PositionSide.LONG, 100, 100);
    for (const p of [98, 96.4, 96, 94.4, 94, 92.4, 92, 90.4, 88]) {
      sim19.updateRealPrices({ DOT: p });
      sim19.tick(true);
    }
    const dotState8 = sim19.staircaseSimBridge.getSymbolState('DOT')?.sevenNodeState;
    assert.equal(dotState8?.currentNode, 8);
    assert.equal(dotState8?.phase, 'FULL_B_9_6_LOOP');
    assert.equal(dotState8?.cutHedgeStepCount, 4);
    assert.equal(dotState8?.legA.amountU, 0);
    assert.equal(dotState8?.legB.amountU, 100);
    assert.equal(dotState8?.hedge.amountU, 100);

    // 价格反转回到 95.0（H 盈亏归零 0%）-> 平对冲，B 晋升为 MAIN_ 普通仓位且总金额 100U
    sim19.updateRealPrices({ DOT: 95.0 });
    sim19.tick(true);
    const dotPositions = sim19.getPositions().filter((p) => p.symbol === 'DOT');
    assert.equal(dotPositions.length, 1);
    assert.ok(dotPositions[0].entryId.startsWith('MAIN_'), '9.6%后反转平对冲应将原B晋升为 MAIN_ 主仓');
    assert.ok(Math.abs((dotPositions[0].cost_usdt || 0) - 100) < 0.2);

    // 19F: maxLoopCount = 3 限制在纯决策函数 & Reopen Guardian 无条件复开校验
    const loopCapAction = decideStaircaseAction(
      {
        legASize: 0,
        legAEntryPrice: 100,
        legARealizedLoss: -5,
        legBSize: 100,
        legBFilledCount: 4,
        hedgeSize: 100,
        hedgePnlPct: 4.0,
        hedgePeakPnlPct: 6.5,
        currentLossPct: 12,
        currentPrice: 88,
      },
      'LONG',
      {
        phase: 'FULL_B_9_6_LOOP',
        cutHedgeStepCount: 4,
        loopCount: 3,
        isPullbackActive: false,
        hedgeReachedProfitTarget: true,
      },
      DEFAULT_STAIRCASE_LOOP_CONFIG
    );
    assert.equal(loopCapAction.type, 'NONE', '达到 maxLoopCount=3 安全阀上限应停止开新原A');

    assert.equal(canAutoReopen({ unconditionalReopen: false }, () => false), false);
    assert.equal(canAutoReopen({ unconditionalReopen: true }, () => false), true);
    const gateBlocked = checkAutoReopenRules(
      { symbol: 'DOTUSDT', side: PositionSide.LONG, amount: 1, initialAmount: 1, entryPrice: 100, markPrice: 95, liquidationPrice: 50, unrealizedPnL: -5, unrealizedPnLPercentage: -5, entryId: 'X', entryTime: 1000, leverage: 20, triggerReason: '止损平仓' },
      { enabled: true, autoReopenEnabled: true, unconditionalReopen: false, reopenTakeProfitOnly: true } as any,
      DEFAULT_SETTINGS,
      95,
      undefined,
      99
    );
    assert.equal(gateBlocked.eligible, false);
    const gateBypassed = checkAutoReopenRules(
      { symbol: 'DOTUSDT', side: PositionSide.LONG, amount: 1, initialAmount: 1, entryPrice: 100, markPrice: 95, liquidationPrice: 50, unrealizedPnL: -5, unrealizedPnLPercentage: -5, entryId: 'X', entryTime: 1000, leverage: 20, triggerReason: '止损平仓' },
      { enabled: true, autoReopenEnabled: true, unconditionalReopen: true, reopenTakeProfitOnly: true } as any,
      DEFAULT_SETTINGS,
      95,
      undefined,
      99
    );
    assert.equal(gateBypassed.eligible, true, '开启无条件复开总开关必须跳过全部6项限制放行');
  } finally {
    if (hadWin19) {
      Object.defineProperty(globalThis, 'window', { value: prevWin19, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs19) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs19, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }
  console.log('✅ 测试 19 通过：终版方案 4轮砍冲、25/25/25/25原B、A+B vs H分流、9.6%双路径闭环及无条件复开全部验证通过');

  // ---------------------------------------------------------------------------
  // 测试 20：0% 保本平对冲时计算 gap = legAFullSizeU - currentAB 并在 gap > 0 时补齐原 A（含 MIN_NOTIONAL 校准与分步失败重试）
  // ---------------------------------------------------------------------------
  // 20A: evaluatePullbackHedgeClose 在 hedgePnlPct <= 0 时返回精确 currentAB 与 restoreGapU
  const beGapPos = evaluatePullbackHedgeClose(
    {
      legASize: 25,
      legAEntryPrice: 100,
      legARealizedLoss: -3,
      legBSize: 50,
      legBFilledCount: 2,
      legAFullSizeU: 100,
      hedgeSize: 75,
      hedgePnlPct: 0,
      hedgePeakPnlPct: 2,
      currentLossPct: 4,
      currentPrice: 96,
    },
    'LONG'
  );
  assert.equal(beGapPos?.type, 'CLOSE_HEDGE_AT_BREAKEVEN');
  if (beGapPos?.type === 'CLOSE_HEDGE_AT_BREAKEVEN') {
    assert.equal(beGapPos.currentAB, 75);
    assert.equal(beGapPos.restoreGapU, 25);
    assert.equal(beGapPos.legAFullSizeU, 100);
  }

  const beGapZero = evaluatePullbackHedgeClose(
    {
      legASize: 0,
      legAEntryPrice: 100,
      legARealizedLoss: -5,
      legBSize: 100,
      legBFilledCount: 4,
      legAFullSizeU: 100,
      hedgeSize: 100,
      hedgePnlPct: -0.2,
      hedgePeakPnlPct: 1,
      currentLossPct: 5,
      currentPrice: 95,
    },
    'LONG'
  );
  assert.equal(beGapZero?.type, 'CLOSE_HEDGE_AT_BREAKEVEN');
  if (beGapZero?.type === 'CLOSE_HEDGE_AT_BREAKEVEN') {
    assert.equal(beGapZero.currentAB, 100);
    assert.equal(beGapZero.restoreGapU, 0);
  }

  const beGapNegativeClamped = evaluatePullbackHedgeClose(
    {
      legASize: 50,
      legAEntryPrice: 100,
      legARealizedLoss: -1,
      legBSize: 75,
      legBFilledCount: 3,
      legAFullSizeU: 100,
      hedgeSize: 150,
      hedgePnlPct: 0,
      hedgePeakPnlPct: 1,
      currentLossPct: 4,
      currentPrice: 96,
    },
    'LONG'
  );
  assert.equal(beGapNegativeClamped?.type, 'CLOSE_HEDGE_AT_BREAKEVEN');
  if (beGapNegativeClamped?.type === 'CLOSE_HEDGE_AT_BREAKEVEN') {
    assert.equal(beGapNegativeClamped.currentAB, 125);
    assert.equal(beGapNegativeClamped.restoreGapU, 0);
  }

  // 20B: stepLiveSymbol 实盘链路测试（gap > 0 补齐 + MIN_NOTIONAL 回读校准 / gap <= 0 不补仓 / RESTORE_A 失败续补）
  const liveFixedCfg = {
    mode: 'FIXED_MANUAL' as const,
    manualParams: {
      startPct: 2,
      bTriggerMultiplier: 1.8,
      cutRatioPct: 25,
      hedgeOpenRatioPct: 25,
      legBAddRatioPct: 25,
      bAddRatiosPct: [25, 25, 25, 25] as [number, number, number, number],
      maxCutHedgeSteps: 4,
    },
  };

  // Case 1: gap > 0 (Node 5: A=25, B=50, H=75, slotTotalAmountU=100) + MIN_NOTIONAL 放大至 30U 回读校准
  const bridge20a = new StaircaseSimBridge();
  let t20 = 1_700_000_000_000;
  let posLongA = {
    symbol: 'OPUSDT',
    side: PositionSide.LONG,
    amount: 1,
    initialAmount: 1,
    entryPrice: 100,
    markPrice: 100,
    liquidationPrice: 50,
    unrealizedPnL: 0,
    unrealizedPnLPercentage: 0,
    entryId: 'LIVE_OP_A',
    entryTime: t20 - 5000,
    leverage: 20,
  };
  let posShortH = {
    symbol: 'OPUSDT',
    side: PositionSide.SHORT,
    amount: 0,
    initialAmount: 0,
    entryPrice: 98,
    markPrice: 98,
    liquidationPrice: 150,
    unrealizedPnL: 0,
    unrealizedPnLPercentage: 0,
    entryId: 'LIVE_OP_H',
    entryTime: t20 - 4000,
    leverage: 20,
  };

  let latestMarkPrice20 = 100;
  const makeLiveExecutor = (opts: { minRestoreNotional?: number; failRestoreOnce?: boolean }) => {
    const calls: any[] = [];
    let failedRestoreOnce = false;
    const executeOrder = async (req: any) => {
      calls.push(req);
      const px = latestMarkPrice20;
      if (req.purpose === 'CUT_A') {
        posLongA = { ...posLongA, amount: Math.max(0, posLongA.amount - (req.quantity || 0)) };
        return { success: true, filledQty: req.quantity, avgPrice: px, filledAmountU: (req.quantity || 0) * px, orderId: 'c1' };
      }
      if (req.purpose === 'OPEN_HEDGE') {
        const q = (req.amountUsdt || 25) / px;
        const prevNotional = posShortH.amount * posShortH.entryPrice;
        const nextQty = posShortH.amount + q;
        posShortH = { ...posShortH, amount: nextQty, entryPrice: nextQty > 0 ? (prevNotional + (req.amountUsdt || 25)) / nextQty : px };
        return { success: true, filledQty: q, avgPrice: px, filledAmountU: req.amountUsdt || 25, orderId: 'h1' };
      }
      if (req.purpose === 'OPEN_B' || req.purpose === 'ADD_B') {
        const q = (req.amountUsdt || 25) / px;
        posLongA = { ...posLongA, amount: posLongA.amount + q };
        return { success: true, filledQty: q, avgPrice: px, filledAmountU: req.amountUsdt || 25, orderId: 'b1' };
      }
      if (req.purpose === 'CLOSE_HEDGE') {
        const q = posShortH.amount;
        posShortH = { ...posShortH, amount: 0 };
        return { success: true, filledQty: q, avgPrice: px, filledAmountU: q * px, orderId: 'ch1' };
      }
      if (req.purpose === 'RESTORE_A') {
        if (opts.failRestoreOnce && !failedRestoreOnce) {
          failedRestoreOnce = true;
          return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: 'TEMP_EXCHANGE_TIMEOUT' };
        }
        const reqU = req.amountUsdt || 25;
        const actualU = opts.minRestoreNotional && reqU < opts.minRestoreNotional ? opts.minRestoreNotional : reqU;
        const adjustedByMinNotional = actualU !== reqU;
        const q = actualU / px;
        posLongA = { ...posLongA, amount: posLongA.amount + q };
        return {
          success: true,
          filledQty: q,
          avgPrice: px,
          filledAmountU: actualU,
          orderId: 'ra1',
          ...(adjustedByMinNotional ? { adjustedByMinNotional: true, minNotional: opts.minRestoreNotional } : {}),
        };
      }
      return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: 'UNEXPECTED' };
    };
    return { calls, executeOrder };
  };

  const exec20a = makeLiveExecutor({ minRestoreNotional: 30 });
  const pushLivePrice = async (bridge: StaircaseSimBridge, price: number, executeOrder: any) => {
    latestMarkPrice20 = price;
    t20 += 2000;
    const pool = [posLongA, ...(posShortH.amount > 0 ? [posShortH] : [])];
    return bridge.stepLiveSymbol({
      symbol: 'OPUSDT',
      sameSymbolPositions: pool as any,
      markPrice: price,
      exchange: 'BINANCE',
      leverage: 20,
      slotTotalAmountU: 100,
      fourTierVolatilityConfig: liveFixedCfg,
      sevenNodeConfig: { estimatedRoundTripFeeRate: 0 },
      enabled: true,
      now: t20,
      executeOrder,
    });
  };

  for (const p of [98, 96.4, 96, 94.4, 94]) {
    await pushLivePrice(bridge20a, p, exec20a.executeOrder);
  }
  const st20aBefore = bridge20a.getSymbolState('OPUSDT', true)?.sevenNodeState;
  assert.equal(st20aBefore?.currentNode, 5);
  assert.equal(Math.round((st20aBefore?.legA.amountU || 0) + (st20aBefore?.legB.amountU || 0)), 75);

  exec20a.calls.length = 0;
  // 价格回调至 96.5（对冲均价 ~95.97，触发 0% 保本平对冲，gap = 100 - 75 = 25，但受 minRestoreNotional=30 放大）
  const unwindRes20a = await pushLivePrice(bridge20a, 96.5, exec20a.executeOrder);
  assert.equal(unwindRes20a?.decisions?.[0]?.action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  const closeCall20a = exec20a.calls.find((c) => c.purpose === 'CLOSE_HEDGE');
  const restoreCall20a = exec20a.calls.find((c) => c.purpose === 'RESTORE_A');
  assert.ok(closeCall20a, 'gap > 0 时必须先平掉对冲仓位');
  assert.ok(restoreCall20a, 'gap > 0 时平对冲后必须自动下达 RESTORE_A 补足差额');
  assert.equal(restoreCall20a.amountUsdt, 25, '下单请求金额必须等于 gap = legAFullSizeU - currentAB = 25U');
  const st20aAfter = bridge20a.getSymbolState('OPUSDT', true)?.sevenNodeState;
  assert.equal(st20aAfter?.legA.amountU, 105, '真实成交 30U（因 MIN_NOTIONAL 放大）后必须如实回写原A账本 (75+30=105U)');
  assert.equal(st20aAfter?.pendingRestoreLegAU ?? 0, 0);

  // Case 2: gap <= 0 (Node 8: A=0, B=100, H=100, slotTotalAmountU=100) -> 仅平对冲，绝不发起 RESTORE_A
  const bridge20b = new StaircaseSimBridge();
  posLongA = { ...posLongA, amount: 1, entryPrice: 100, markPrice: 100 };
  posShortH = { ...posShortH, amount: 0, entryPrice: 98, markPrice: 98 };
  const exec20b = makeLiveExecutor({});
  for (const p of [98, 96.4, 96, 94.4, 94, 92.4, 92, 90.4]) {
    await pushLivePrice(bridge20b, p, exec20b.executeOrder);
  }
  assert.equal(bridge20b.getSymbolState('OPUSDT', true)?.sevenNodeState?.currentNode, 8);
  exec20b.calls.length = 0;
  const unwindRes20b = await pushLivePrice(bridge20b, 95.5, exec20b.executeOrder);
  assert.equal(unwindRes20b?.decisions?.[0]?.action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.ok(exec20b.calls.some((c) => c.purpose === 'CLOSE_HEDGE'), 'gap <= 0 时仍应正常平掉对冲');
  assert.equal(exec20b.calls.some((c) => c.purpose === 'RESTORE_A'), false, 'A+B >= 原A全仓位时不得额外补仓 RESTORE_A');
  assert.equal(bridge20b.getSymbolState('OPUSDT', true)?.sevenNodeState?.legA.amountU, 100);

  // Case 3: CLOSE_HEDGE 成功但 RESTORE_A 首次失败 -> 退避后下一帧仅续补 gap=25U 而不重复平对冲，完成后清零 pendingRestoreLegAU
  const bridge20c = new StaircaseSimBridge();
  posLongA = { ...posLongA, amount: 1, entryPrice: 100, markPrice: 100 };
  posShortH = { ...posShortH, amount: 0, entryPrice: 98, markPrice: 98 };
  const exec20c = makeLiveExecutor({ failRestoreOnce: true });
  for (const p of [98, 96.4, 96, 94.4, 94]) {
    await pushLivePrice(bridge20c, p, exec20c.executeOrder);
  }
  exec20c.calls.length = 0;
  await pushLivePrice(bridge20c, 96.5, exec20c.executeOrder);
  const st20cMid = bridge20c.getSymbolState('OPUSDT', true)?.sevenNodeState;
  assert.equal(st20cMid?.hedge.amountU, 0, '对冲单已成交应清零');
  assert.equal(st20cMid?.pendingRestoreLegAU, 25, 'RESTORE_A 失败后必须保留待续补 gap=25U');

  // 跨过 5s 失败退避窗口，下一帧续补
  t20 += 6000;
  exec20c.calls.length = 0;
  const retryRes20c = await pushLivePrice(bridge20c, 96.6, exec20c.executeOrder);
  assert.equal(retryRes20c?.decisions?.[0]?.action, 'UNWIND_HEDGE_AND_RESTORE_NORMAL');
  assert.equal(exec20c.calls.some((c) => c.purpose === 'CLOSE_HEDGE'), false, '续补阶段不得重复平对冲');
  const retryRestore20c = exec20c.calls.find((c) => c.purpose === 'RESTORE_A');
  assert.ok(retryRestore20c, '退避结束后必须自动续补 RESTORE_A');
  assert.equal(retryRestore20c.amountUsdt, 25);
  const st20cFinal = bridge20c.getSymbolState('OPUSDT', true)?.sevenNodeState;
  assert.equal(st20cFinal?.pendingRestoreLegAU ?? 0, 0);
  assert.equal(st20cFinal?.legA.amountU, 100);
  console.log('✅ 测试 20 通过：0% 保本平对冲 gap=legAFullSizeU-currentAB 差额补齐、gap<=0 豁免、MIN_NOTIONAL 校准与续补恢复全部验证通过');

  // ------------------------------------------------------------------
  // 21. 纯两仓模式杠杆无关性、实盘第4档对冲确认后开A、与最大换仓轮次上限验证
  // ------------------------------------------------------------------
  console.log('\n[测试 21] 纯两仓模式：5x/50x 杠杆纯价格口径一致、实盘第4档部分平仓阻断重开A、及最大轮次上限闭环...');
  const hadWin21 = 'window' in globalThis;
  const prevWin21 = (globalThis as { window?: unknown }).window;
  const hadLs21 = 'localStorage' in globalThis;
  const prevLs21 = (globalThis as { localStorage?: unknown }).localStorage;
  const mockLs21a = createMockLocalStorage({});
  Object.defineProperty(globalThis, 'window', { value: { localStorage: mockLs21a, speechSynthesis: null }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: mockLs21a, configurable: true, writable: true });
  try {
    const { MarketSimulator } = await import('../services/marketSimulator');
    const twoLegLevCfg = normalizeFourTierVolatilityConfig({
      mode: 'FIXED_MANUAL',
      manualFixed: {
        fixedLossStepPct: 4,
        fixedLegBTriggerMultiplier: 1.8,
        fixedCutRatioOfInitial: 0.25,
        fixedHedgeOpenRatioOfInitial: 0.25,
        fixedLegBAddRatiosOfInitial: [0.25, 0.25, 0.25],
      },
    });
    const makeLevSim = (lev: number) => {
      const s = new MarketSimulator(
        { marginBalance: 5000, totalBalance: 5000, totalUnrealizedPnL: 0, availableBalance: 5000, marginRatio: 0, maintenanceMargin: 0 } as any,
        [{
          symbol: 'LINK',
          side: PositionSide.LONG,
          amount: 1,
          initialAmount: 1,
          entryPrice: 100,
          markPrice: 100,
          liquidationPrice: 10,
          unrealizedPnL: 0,
          unrealizedPnLPercentage: 0,
          entryId: `LINK_MAIN_${lev}`,
          entryTime: 1000,
          cost_usdt: 100,
          leverage: lev,
        }],
        {
          ...DEFAULT_SETTINGS,
          profit: { ...DEFAULT_SETTINGS.profit, enabled: false },
          hedging: { ...DEFAULT_SETTINGS.hedging, enabled: false },
          stopLoss: {
            ...DEFAULT_SETTINGS.stopLoss,
            staircaseAntiLiqEnabled: true,
            staircaseDisableLegB: true,
            staircaseTwoLegProfitBufferPct: 1,
            staircaseTwoLegTier3RemainPct: 0.5,
            staircaseHedgeProfitTargetPct: 6,
            staircaseHedgeDrawdownPct: 2,
            staircaseMaxRounds: 3,
            staircaseFourTierConfig: twoLegLevCfg,
          },
          system: { ...DEFAULT_SETTINGS.system, realTrading: false, voiceBroadcast: false },
        },
        () => {},
        [],
        [],
        []
      );
      (s as any).bootTime = 0;
      return s;
    };

    const sim5x = makeLevSim(5);
    const sim50x = makeLevSim(50);
    for (const sim of [sim5x, sim50x]) {
      sim.updateRealPrices({ LINK: 96 });
      sim.tick(true);
      assert.equal(sim.staircaseSimBridge.getSymbolState('LINK')?.sevenNodeState?.currentNode, 1);
      // 103.5 权重净收益 +0.672% < 1% -> 无论 5x 还是 50x 都不得提前触发
      sim.updateRealPrices({ LINK: 103.5 });
      sim.tick(true);
      assert.equal(sim.staircaseSimBridge.getSymbolState('LINK')?.sevenNodeState?.currentNode, 1);
      // 104.2 权重净收益 +1.015% >= 1% -> 无论 5x 还是 50x 同价触发第 1 档解套恢复 NORMAL
      sim.updateRealPrices({ LINK: 104.2 });
      sim.tick(true);
      assert.equal(sim.staircaseSimBridge.getSymbolState('LINK')?.sevenNodeState?.currentNode, 0);
      assert.equal(sim.getPositions().filter((p) => p.symbol === 'LINK').length, 1);
    }

    // 21B: 实盘第4档(A=0) 部分平对冲时严禁提前 REOPEN_A；确认全部平空后再 REOPEN_A；第3轮达到上限停止续开
    const bridge21 = new StaircaseSimBridge();
    let t21 = 1_800_000_000_000;
    let pos21A: any = {
      symbol: 'ARBUSDT',
      side: PositionSide.LONG,
      amount: 1,
      initialAmount: 1,
      entryPrice: 100,
      markPrice: 100,
      liquidationPrice: 50,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'LIVE_ARB_A',
      entryTime: t21 - 5000,
      leverage: 20,
    };
    let pos21H: any = {
      symbol: 'ARBUSDT',
      side: PositionSide.SHORT,
      amount: 0,
      initialAmount: 0,
      entryPrice: 96,
      markPrice: 96,
      liquidationPrice: 150,
      unrealizedPnL: 0,
      unrealizedPnLPercentage: 0,
      entryId: 'LIVE_ARB_H',
      entryTime: t21 - 4000,
      leverage: 20,
    };
    let partialCloseHedgeOnce = true;
    const calls21: any[] = [];
    const reopenPayloads21: any[] = [];
    let latestMark21 = 100;
    const exec21 = async (req: any) => {
      calls21.push(req);
      const px = latestMark21;
      if (req.purpose === 'CUT_A') {
        pos21A = { ...pos21A, amount: Math.max(0, pos21A.amount - (req.quantity || 0)) };
        return { success: true, filledQty: req.quantity, avgPrice: px, filledAmountU: (req.quantity || 0) * px, orderId: 'c21' };
      }
      if (req.purpose === 'OPEN_HEDGE') {
        const q = (req.amountUsdt || 25) / px;
        const prevNotional = pos21H.amount * pos21H.entryPrice;
        const nextQty = pos21H.amount + q;
        pos21H = { ...pos21H, amount: nextQty, entryPrice: nextQty > 0 ? (prevNotional + (req.amountUsdt || 25)) / nextQty : px };
        return { success: true, filledQty: q, avgPrice: px, filledAmountU: req.amountUsdt || 25, orderId: 'h21' };
      }
      if (req.purpose === 'CLOSE_HEDGE') {
        if (partialCloseHedgeOnce) {
          partialCloseHedgeOnce = false;
          const halfQ = pos21H.amount * 0.5;
          pos21H = { ...pos21H, amount: pos21H.amount - halfQ };
          return { success: true, filledQty: halfQ, avgPrice: px, filledAmountU: halfQ * px, orderId: 'ch21_part' };
        }
        const fullQ = pos21H.amount;
        pos21H = { ...pos21H, amount: 0 };
        return { success: true, filledQty: fullQ, avgPrice: px, filledAmountU: fullQ * px, orderId: 'ch21_full' };
      }
      if (req.purpose === 'REOPEN_A') {
        const q = (req.amountUsdt || 100) / px;
        pos21A = { ...pos21A, amount: q, entryPrice: px, entryId: 'LIVE_ARB_A_NEW' };
        return { success: true, filledQty: q, avgPrice: px, filledAmountU: req.amountUsdt || 100, orderId: 'ra21' };
      }
      return { success: false, filledQty: 0, avgPrice: 0, filledAmountU: 0, error: 'UNEXPECTED' };
    };

    const step21 = async (px: number) => {
      latestMark21 = px;
      t21 += 6000;
      const pool = [...(pos21A.amount > 0 ? [pos21A] : []), ...(pos21H.amount > 0 ? [pos21H] : [])];
      return bridge21.stepLiveSymbol({
        symbol: 'ARBUSDT',
        sameSymbolPositions: pool,
        markPrice: px,
        exchange: 'BINANCE',
        leverage: 20,
        maxRounds: 3,
        slotTotalAmountU: 100,
        fourTierVolatilityConfig: twoLegLevCfg,
        sevenNodeConfig: {
          disableLegB: true,
          twoLegProfitBufferRatio: 0.01,
          twoLegTier3RemainProfitRatio: 0.005,
          hedgeProfitTargetRatio: 0.06,
          hedgeDrawdownRatioForFullClear: 0.02,
          estimatedRoundTripFeeRate: 0,
        },
        enabled: true,
        now: t21,
        executeOrder: exec21,
        onPositionReopened: (p) => reopenPayloads21.push(p),
      });
    };

    for (const px of [96, 92, 88, 84]) {
      await step21(px);
    }
    assert.equal(bridge21.getSymbolState('ARBUSDT', true)?.sevenNodeState?.currentNode, 7);
    assert.equal(pos21A.amount, 0);

    // 冲高至 83.5 (+7% >= 6%) 再回调至 85.5 (回调 >= 2%) -> 第1次平对冲仅部分成交 50%，必须阻断 REOPEN_A
    await step21(83.5);
    calls21.length = 0;
    await step21(85.5);
    assert.equal(calls21.some((c) => c.purpose === 'CLOSE_HEDGE'), true);
    assert.equal(calls21.some((c) => c.purpose === 'REOPEN_A'), false, '对冲未完全清仓确认时严禁提前重开原A');
    assert.equal(bridge21.getSymbolState('ARBUSDT', true)?.sevenNodeState?.pendingClearHedgeOnly, true);

    // 下一帧续平剩余对冲 100% 确认后，必须紧接重开等量 100U 原A
    calls21.length = 0;
    await step21(85.5);
    assert.equal(calls21.some((c) => c.purpose === 'CLOSE_HEDGE'), true);
    assert.equal(calls21.some((c) => c.purpose === 'REOPEN_A'), true, '对冲确认全部清仓后必须新开等量原A');
    assert.equal(reopenPayloads21.length, 1);
    assert.equal(bridge21.getSymbolState('ARBUSDT', true)?.completedRounds, 1);

    // 模拟已达第 2 轮完成，第 3 轮触发第4档全平后达到 maxRounds=3 上限 -> 只全平对冲、不再重开原A，进入 ALL_DONE
    const stForCap = bridge21.getSymbolState('ARBUSDT', true)!;
    stForCap.completedRounds = 2;
    for (const px of [82, 78, 75, 71]) {
      await step21(px);
    }
    const peakFinalPx = latestMark21 * 0.88;
    await step21(peakFinalPx);
    calls21.length = 0;
    reopenPayloads21.length = 0;
    const capRes = await step21(peakFinalPx * 1.035);
    assert.equal(calls21.some((c) => c.purpose === 'CLOSE_HEDGE'), true);
    assert.equal(calls21.some((c) => c.purpose === 'REOPEN_A'), false, '达到 maxRounds=3 上限后严禁继续新开原A');
    assert.equal(capRes?.state.stage, 'ALL_DONE');
    assert.equal(capRes?.state.completedRounds, 3);
    console.log('✅ 测试 21 通过：纯两仓模式杠杆无关性、实盘第4档对冲确认门禁与最大换仓轮次上限验证通过');
  } finally {
    if (hadWin21) {
      Object.defineProperty(globalThis, 'window', { value: prevWin21, configurable: true, writable: true });
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
    if (hadLs21) {
      Object.defineProperty(globalThis, 'localStorage', { value: prevLs21, configurable: true, writable: true });
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  }

  console.log('\n🎉 ALL_STAIRCASE_HEDGE_TESTS_PASSED');
}

runStaircaseHedgeVerification().catch((err) => {
  console.error('❌ StaircaseHedge 回归测试失败:', err);
  process.exit(1);
});
