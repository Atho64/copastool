// @module agent-stop.ts: typed terminal reasons for agent/chat runs. Every
// non-trivial exit reports one code plus a user-facing Indonesian explanation
// and an actionable hint, and is logged to the project decision log.

export type AgentStopReason =
  | 'completed'
  | 'user_cancelled'
  | 'idle_timeout'
  | 'provider_error'
  | 'token_limit'
  | 'iteration_limit'
  | 'malformed_limit'
  | 'empty_response'
  | 'content_block'
  | 'compaction_error'
  | 'gate_cancelled'
  | 'loop_guard';

export type AgentStopAction = 'api_settings' | 'retry';

export interface AgentRunSummary {
  reason: AgentStopReason;
  detail: string;
  message: string;
  loopCount: number;
  action?: AgentStopAction;
}

interface StopContext {
  detail?: string;
  action?: AgentStopAction;
  idleMs?: number;
  maxTurns?: number;
  malformedCount?: number;
}

function trimDetail(text: string | undefined, max = 260): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

export function isTokenLimitFinish(finishReason: string | null | undefined): boolean {
  const f = String(finishReason || '').toUpperCase();
  return f === 'LENGTH' || f === 'MAX_TOKENS';
}

export function isContentBlockReason(reason: string | null | undefined): boolean {
  const r = String(reason || '').toUpperCase();
  return r === 'CONTENT_FILTER' || r === 'REFUSAL' || r === 'SAFETY'
    || r === 'RECITATION' || r === 'BLOCKLIST' || r === 'PROHIBITED_CONTENT';
}

export function classifyThrownStopError(err: unknown): { reason: AgentStopReason; detail: string } {
  const obj = err !== null && typeof err === 'object' ? err as Record<string, unknown> : {};
  const detail = String(obj.message || err || 'Kesalahan tidak dikenal.');
  if (obj.name === 'AiAbortError') {
    if (obj.reason === 'timeout') {
      return { reason: 'idle_timeout', detail };
    }
    return { reason: 'user_cancelled', detail: 'Dibatalkan oleh pengguna.' };
  }
  if (obj.emptyResponse) {
    if (isContentBlockReason(String(obj.blockReason || ''))) {
      return { reason: 'content_block', detail };
    }
    if (isTokenLimitFinish(String(obj.finishReason || ''))) {
      return { reason: 'token_limit', detail: 'Respons habis karena batas token sebelum ada teks jawaban.' };
    }
    return { reason: 'empty_response', detail };
  }
  return { reason: 'provider_error', detail };
}

export function describeStopReason(reason: AgentStopReason, ctx: StopContext = {}): string {
  const detail = trimDetail(ctx.detail);
  switch (reason) {
    case 'completed':
      return 'Selesai.';
    case 'user_cancelled':
      return 'Dihentikan oleh pengguna.';
    case 'idle_timeout': {
      const secs = ctx.idleMs && ctx.idleMs > 0 ? ` (${Math.round(ctx.idleMs / 1000)} detik tanpa data)` : '';
      return `Berhenti karena timeout provider${secs}. Naikkan Timeout Diam di Pengaturan API atau periksa koneksi lalu kirim "lanjutkan".${detail ? ` Detail: ${detail}` : ''}`;
    }
    case 'provider_error':
      if (ctx.action === 'api_settings') return 'Provider menolak akses. Periksa API key dan izin akun di Pengaturan API.';
      if (ctx.action === 'retry') return 'Provider belum merespons setelah beberapa percobaan. Coba lagi untuk melanjutkan dari langkah terakhir.';
      return `Provider menolak permintaan: ${detail || 'alasan tidak tersedia'}. Periksa model dan pengaturan API.`;
    case 'token_limit':
      return `Berhenti karena batas token output model tercapai (finish_reason length/max_tokens). Naikkan Max Output Tokens di Pengaturan API lalu ketik "lanjutkan".${detail ? ` Detail: ${detail}` : ''}`;
    case 'iteration_limit':
      return `Berhenti karena batas ${ctx.maxTurns ?? 0} giliran tool tercapai sebelum agent selesai. Ketik "lanjutkan" untuk melanjutkan, atau atur Agent Max Turns ke 0 (unlimited).`;
    case 'malformed_limit':
      return `Berhenti karena ${ctx.malformedCount || 3} balasan tool call tidak bisa diparse berturut-turut. Model kesulitan mengikuti format tool; coba ulangi instruksi, persingkat permintaan, atau ganti model.`;
    case 'empty_response':
      return `Berhenti karena provider tidak mengirim teks jawaban meski sudah dicoba ulang. ${detail || 'Periksa kompatibilitas model atau coba model lain.'}`;
    case 'content_block':
      return `Berhenti karena provider memblokir jawaban (filter keamanan/konten). Ubah instruksi atau gunakan model/provider lain.${detail ? ` Detail: ${detail}` : ''}`;
    case 'compaction_error':
      return `Berhenti karena konteks terlalu besar dan pemadatan konteks gagal. ${detail || 'Mulai sesi baru atau naikkan ukuran context window.'}`;
    case 'gate_cancelled':
      return `Berhenti karena permintaan persetujuan dibatalkan${detail ? `: ${detail}` : ' (kartu ditutup, sesi/proyek diganti, atau tombol Stop ditekan)'}. Lanjutkan dengan instruksi baru.`;
    case 'loop_guard':
      return `Berhenti karena pengaman loop agent mendeteksi pekerjaan berulang tanpa kemajuan.${detail ? ` Detail: ${detail}` : ''}`;
  }
}
