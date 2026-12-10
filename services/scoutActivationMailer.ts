/**
 * 📧 [QQ SMTP Activation Request Mailer]
 * services/scoutActivationMailer.ts
 *
 * 从环境变量读取独立发信 QQ 邮箱与 SMTP 授权码（绝不硬编码任何明文密码）。
 * 动态生成唯一申请单号 (REQ-YYYYMMDD-随机4位)，将客户授权申请详情投递至预设客服收件邮箱。
 */

import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { SCOUT_TIER_SPECS, ScoutTier, getMachineId } from './scoutEntitlements';

export interface ScoutEmailRequestInput {
  customerEmail: string;
  targetTier: ScoutTier | string;
  antiLiqAddon?: boolean;
  rebateUid?: string;
  rebateExchange?: string;
  machineId?: string;
}

export interface ScoutEmailRequestResult {
  success: boolean;
  requestNo: string;
  machineId: string;
  sentAt?: number;
  error?: string;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeHtml(raw: string): string {
  return String(raw || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function generateRequestNo(nowDate: Date = new Date()): string {
  const yyyy = nowDate.getFullYear();
  const mm = String(nowDate.getMonth() + 1).padStart(2, '0');
  const dd = String(nowDate.getDate()).padStart(2, '0');
  const rand4 = crypto.randomInt(1000, 10000);
  return `REQ-${yyyy}${mm}${dd}-${rand4}`;
}

export async function sendScoutActivationRequestEmail(
  input: ScoutEmailRequestInput
): Promise<ScoutEmailRequestResult> {
  const customerEmail = String(input.customerEmail || '').trim();
  const machineId = String(input.machineId || getMachineId()).trim().toUpperCase();
  const requestNo = generateRequestNo();

  if (!EMAIL_REGEX.test(customerEmail)) {
    return {
      success: false,
      requestNo,
      machineId,
      error: '请填写有效的客户联系邮箱地址',
    };
  }

  const rawTier = String(input.targetTier || 'BASIC').trim().toUpperCase() as ScoutTier;
  const tierSpec = SCOUT_TIER_SPECS[rawTier];
  if (!tierSpec || rawTier === 'TRIAL') {
    return {
      success: false,
      requestNo,
      machineId,
      error: '请选择有效的付费订阅档位（BASIC / INTERMEDIATE / ADVANCED / VIP / INSTITUTION）',
    };
  }

  const smtpUser = String(process.env.SCOUT_SMTP_USER || '').trim();
  const smtpPass = String(process.env.SCOUT_SMTP_PASS || '').trim();
  const smtpHost = String(process.env.SCOUT_SMTP_HOST || 'smtp.qq.com').trim();
  const smtpPort = Number(process.env.SCOUT_SMTP_PORT || 465);
  const smtpSecure = process.env.SCOUT_SMTP_SECURE
    ? process.env.SCOUT_SMTP_SECURE === 'true'
    : smtpPort === 465;
  const supportEmail = String(
    process.env.SCOUT_SUPPORT_EMAIL || process.env.SCOUT_RECEIVER_EMAIL || smtpUser
  ).trim();

  if (!smtpUser || !smtpPass || !supportEmail) {
    return {
      success: false,
      requestNo,
      machineId,
      error:
        '服务端发信邮箱尚未配置环境变量 (SCOUT_SMTP_USER / SCOUT_SMTP_PASS / SCOUT_SUPPORT_EMAIL)',
    };
  }

  const antiLiqAddon = Boolean(input.antiLiqAddon);
  const rebateUid = String(input.rebateUid || '').trim();
  const rebateExchange = String(input.rebateExchange || '').trim();
  const antiLiqStatusText = tierSpec.antiLiqIncluded
    ? '档位默认已包含（无需额外加购）'
    : antiLiqAddon
      ? '是（申请单独加购防爆仓联动解锁）'
      : '否';

  const uidDisplay = rebateUid
    ? `${rebateExchange ? `[${rebateExchange}] ` : ''}${rebateUid}`
    : '未填写';

  const submittedAtStr = new Date().toISOString();

  const textBody = [
    '【带单侦察兵离线授权申请通知】',
    `唯一申请单号: ${requestNo}`,
    `客户邮箱: ${customerEmail}`,
    `本机机器码: ${machineId}`,
    `目标档位: ${tierSpec.name} (${tierSpec.tier} / ${tierSpec.priceLabel})`,
    `是否加购防爆仓: ${antiLiqStatusText}`,
    `交易所返佣 UID: ${uidDisplay}`,
    `提交时间 (UTC): ${submittedAtStr}`,
  ].join('\n');

  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden;">
      <div style="background: #0f172a; color: #f8fafc; padding: 16px 20px;">
        <h2 style="margin: 0; font-size: 18px;">带单侦察兵离线授权申请</h2>
        <p style="margin: 6px 0 0; font-size: 13px; color: #94a3b8;">申请单号：<strong>${escapeHtml(requestNo)}</strong></p>
      </div>
      <div style="padding: 20px; background: #ffffff; color: #1e293b; font-size: 14px; line-height: 1.7;">
        <table style="width: 100%; border-collapse: collapse;">
          <tr><td style="padding: 6px 0; color: #64748b; width: 150px;">唯一申请单号：</td><td style="padding: 6px 0; font-weight: 700; color: #0f172a;">${escapeHtml(requestNo)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">客户联系邮箱：</td><td style="padding: 6px 0;">${escapeHtml(customerEmail)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">本机机器码：</td><td style="padding: 6px 0; font-family: monospace; font-weight: 700;">${escapeHtml(machineId)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">目标订阅档位：</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(`${tierSpec.name} (${tierSpec.tier} / ${tierSpec.priceLabel})`)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">是否加购防爆仓：</td><td style="padding: 6px 0;">${escapeHtml(antiLiqStatusText)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">交易所返佣 UID：</td><td style="padding: 6px 0; font-family: monospace;">${escapeHtml(uidDisplay)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">提交时间 (UTC)：</td><td style="padding: 6px 0; color: #64748b;">${escapeHtml(submittedAtStr)}</td></tr>
        </table>
      </div>
    </div>
  `.trim();

  try {
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: Number.isFinite(smtpPort) ? smtpPort : 465,
      secure: smtpSecure,
      auth: {
        user: smtpUser,
        pass: smtpPass,
      },
      connectionTimeout: 10000,
      greetingTimeout: 10000,
      socketTimeout: 15000,
    });

    await transporter.sendMail({
      from: `"带单侦察兵授权系统" <${smtpUser}>`,
      to: supportEmail,
      replyTo: customerEmail,
      subject: `[授权申请 ${requestNo}] ${tierSpec.name}(${tierSpec.tier}) - ${machineId}`,
      text: textBody,
      html: htmlBody,
    });

    return {
      success: true,
      requestNo,
      machineId,
      sentAt: Date.now(),
    };
  } catch (err: any) {
    return {
      success: false,
      requestNo,
      machineId,
      error: `邮件投递失败: ${err?.message || String(err)}`,
    };
  }
}
