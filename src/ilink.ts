import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type {
  CDNMedia,
  GetConfigResponse,
  GetUpdatesResponse,
  GetUploadUrlResponse,
  PendingMessage,
  QRCodeResponse,
  QRCodeStatusResponse,
  SentChunk,
  Session,
  TextItem,
  UploadedMedia,
  WeixinMessage,
} from "./types.js";
import { clearLoginVerified, markLoginVerified } from "./login-state.js";
import { extractQuote } from "./quote.js";
import { decryptCdnMedia, extractText, imageExtension } from "./utils.js";
import { isRemoteUser } from "./remote-user.js";
import { type RelayContent, relayFromDisk } from "./node-relay.js";
import type { SendResult } from "./node-transport.js";

// How a send to a remote user (a message forwarded from another node) gets
// back to that node. Replaceable for tests.
export type RemoteSender = (address: string, content: RelayContent) => Promise<SendResult>;

export const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
// The credential this client used is dead and was cleared: the user has to
// scan a QR code again.
export const SESSION_EXPIRED = "Session expired, please login again";
// The request was rejected, but the token on disk is no longer the one we
// used — another session (or the CLI) logged in while this call was in
// flight. Nothing is wrong with that newer login, and callers must not flag
// it as expired; the fresh credential has been adopted, so retry.
export const SESSION_REPLACED =
  "Session was replaced by a newer login — retry with the new credential";
// sendmessage answered ret -2: WeChat would not accept this reply on the
// conversation's context_token. A token only covers a limited window after the
// user's last message (about 24 h, and a handful of replies), so after a long
// silence there is nothing to send with until the user writes again.
export const CONTEXT_TOKEN_REJECTED =
  "WeChat rejected the reply's context_token (ret -2)";
export const CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const BASE_INFO = { channel_version: "1.0.0" } as const;
const TEXT_LIMIT = 2000;
const WECHAT_DIR = path.join(os.homedir(), ".claude", "wechat");
const SESSION_FILE = path.join(WECHAT_DIR, "session.json");
const OLD_SESSION_FILE = path.join(os.homedir(), ".claude", "wechat-session.json");
const CONTEXT_TOKENS_FILE = path.join(WECHAT_DIR, "context_tokens.json");

function deleteContextTokensFile(): void {
  try {
    fs.unlinkSync(CONTEXT_TOKENS_FILE);
  } catch {}
}

// The bot token currently on disk, if any — what a new login replaces.
function readSessionFileToken(): string | undefined {
  try {
    const t = (JSON.parse(fs.readFileSync(SESSION_FILE, "utf-8")) as Partial<Session>).botToken;
    return typeof t === "string" ? t : undefined;
  } catch {
    return undefined;
  }
}

function readContextTokensFile(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(CONTEXT_TOKENS_FILE, "utf-8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

function generateUin(): string {
  const n = crypto.randomBytes(4).readUInt32BE();
  return Buffer.from(String(n)).toString("base64");
}

function parseBody(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

// `ret` and `errcode` both appear across this API, sometimes together.
function errorCodes(body: unknown): number[] {
  if (typeof body !== "object" || body === null) return [];
  const data = body as { ret?: unknown; errcode?: unknown };
  return [data.ret, data.errcode].filter(
    (c): c is number => typeof c === "number"
  );
}

// The id the server assigned to a message we just sent — the one exact way to
// recognise a quote of that message later (a quoted reply carries the quoted
// message's id and nothing else).
//
// Read out of the raw response text, not the parsed body, on purpose: the API
// sends it as a bare JSON number of 19 digits ({"message_id":7504206776136071048})
// and JSON.parse rounds anything past 2^53, which would leave us matching
// quotes against an id the server never issued.
export function sentMessageId(raw: string): string | undefined {
  // A quoted string of any shape, or a bare number kept as written — the
  // server sends the latter, but an id is an opaque handle and nothing here
  // should insist it looks numeric.
  const m = raw.match(
    /"(?:message_id|msg_id|svr_id)"\s*:\s*(?:"([^"\\]{1,64})"|(\d{1,32}))/
  );
  return m?.[1] ?? m?.[2];
}

function generateClientId(): string {
  return `wechat-claude-${crypto.randomBytes(8).toString("hex")}`;
}

export class ILinkClient {
  private session: Session | null = null;
  remoteSender: RemoteSender = relayFromDisk;

  // Throws if the session could not be persisted. The whole point of a login
  // is the file it leaves behind — the daemon that starts afterwards has
  // nothing else to read — so a caller must not be able to report success
  // while the write silently failed on permissions or a full disk.
  setSession(session: Session): void {
    const previous = this.session;
    const replacing = previous?.botToken ?? readSessionFileToken();
    this.session = session;
    try {
      this.saveSession();
    } catch (err) {
      this.session = previous;
      throw new Error(
        `Logged in, but the session could not be saved to ${SESSION_FILE}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
    // A token that has just come back from a confirmed QR scan is as verified
    // as it gets.
    markLoginVerified();
    // Every context_token belongs to the login it arrived under. After a new
    // one, sendmessage still answers ret 0 on an old token — and the message
    // never reaches the user. Without a token the send fails out loud instead
    // ("they must send a message first"), which is the truth.
    if (replacing !== undefined && replacing !== session.botToken) {
      this.forgetContextTokens();
      deleteContextTokensFile();
    }
  }

  // Pick up a login made by another process since this one last looked. An
  // MCP server outlives logins, and the old credential is not always refused
  // outright — a send on it can come back ret 0 and never arrive. Called before
  // every send; a file read is cheap next to a lost reply.
  private adoptNewerLogin(): void {
    const onDisk = readSessionFileToken();
    if (onDisk !== undefined && onDisk !== this.session?.botToken)
      this.tryRestoreSession(true);
  }

  private forgetContextTokens(): void {
    this.contextTokens.clear();
    this.trackedHere.clear();
    this.typingTickets.clear();
  }

  private saveSession(): void {
    if (!fs.existsSync(WECHAT_DIR)) fs.mkdirSync(WECHAT_DIR, { recursive: true });
    fs.writeFileSync(SESSION_FILE, JSON.stringify(this.session), { mode: 0o600 });
    process.stderr.write(`[wechat-claude] Session saved to ${SESSION_FILE}\n`);
  }

  tryRestoreSession(quiet = false): boolean {
    for (const file of [SESSION_FILE, OLD_SESSION_FILE]) {
      try {
        if (!fs.existsSync(file)) {
          if (!quiet)
            process.stderr.write(`[wechat-claude] Session file not found: ${file}\n`);
          continue;
        }
        const data = JSON.parse(fs.readFileSync(file, "utf-8")) as Session;
        if (data.botToken && data.ilinkBotId && data.ilinkUserId) {
          // Adopting a newer login (another process scanned a QR code): the
          // tokens this process holds belong to the old one.
          if (this.session && this.session.botToken !== data.botToken)
            this.forgetContextTokens();
          this.session = data;
          process.stderr.write(`[wechat-claude] Session restored from ${file}\n`);
          if (file === OLD_SESSION_FILE) {
            // Best-effort migration: a failed copy must not turn a session we
            // just restored into a failed restore.
            try {
              this.saveSession();
              fs.unlinkSync(OLD_SESSION_FILE);
            } catch {}
          }
          return true;
        }
      } catch (err) {
        process.stderr.write(`[wechat-claude] Error reading ${file}: ${err}\n`);
      }
    }
    return false;
  }

  // Clear both files: isLoggedIn re-reads from disk when it has no token, so
  // leaving the legacy file behind would silently undo a logout.
  //
  // `expectedToken` guards the expiry path: a rejected request may have been
  // in flight while another session (or the CLI) logged in and wrote a fresh
  // token, and deleting that would log the user out of a login that had just
  // succeeded. Deletion is unconditional only for an explicit logout.
  // Returns whether anything was actually removed.
  private clearSessionFile(expectedToken?: string): boolean {
    let removed = false;
    for (const file of [SESSION_FILE, OLD_SESSION_FILE]) {
      try {
        if (!fs.existsSync(file)) continue;
        if (expectedToken !== undefined && !this.fileHasToken(file, expectedToken)) {
          continue;
        }
        fs.unlinkSync(file);
        removed = true;
      } catch {
        // non-fatal
      }
    }
    return removed;
  }

  // Whether the credential on disk is still the one a request failed with.
  // Unreadable or malformed content counts as ours: it cannot be a fresh
  // login, and leaving it behind would keep `isLoggedIn` true forever.
  private fileHasToken(file: string, token: string): boolean {
    try {
      const data = JSON.parse(fs.readFileSync(file, "utf-8")) as Partial<Session>;
      return data.botToken === undefined || data.botToken === token;
    } catch {
      return true;
    }
  }

  // Shared by every path that learns the credential is dead (errcode -14).
  // Returns which of the two situations it was, because they need opposite
  // responses: an expiry means stop and ask the user to log in again, while a
  // replacement means pick up the newer credential and carry on.
  private handleExpiredSession(): typeof SESSION_EXPIRED | typeof SESSION_REPLACED {
    const failed = this.session?.botToken;
    this.session = null;
    // The tokens belonged to the dead credential either way. This has to
    // happen here: once session.json is gone, the next login cannot tell it
    // is replacing anything, and would leave them for replies to vanish on.
    this.forgetContextTokens();
    // Only forget the verification stamp if this really was the live
    // credential; a concurrent login owns both the file and the stamp.
    if (this.clearSessionFile(failed)) {
      clearLoginVerified();
      deleteContextTokensFile();
      return SESSION_EXPIRED;
    }
    // A newer token is on disk — adopt it rather than declaring an expiry.
    this.tryRestoreSession(true);
    return SESSION_REPLACED;
  }
  private updatesCursor = "";
  private pendingMessages: PendingMessage[] = [];
  private contextTokens = new Map<string, string>();
  // Users whose token this process received from WeChat itself.
  private trackedHere = new Set<string>();
  private typingTickets = new Map<string, { ticket: string; expiry: number }>();
  private polling = false;
  private pollAbort: AbortController | null = null;
  private typingIntervals = new Map<string, ReturnType<typeof setInterval>>();

  startTypingKeepAlive(userId: string, shouldContinue?: () => boolean): void {
    this.stopTypingKeepAlive(userId);
    this.sendTyping(userId, true);
    const interval = setInterval(() => {
      if (shouldContinue && !shouldContinue()) {
        this.stopTypingKeepAlive(userId);
        this.sendTyping(userId, false);
        return;
      }
      this.sendTyping(userId, true);
    }, 4000);
    this.typingIntervals.set(userId, interval);
  }

  stopTypingKeepAlive(userId: string): void {
    const interval = this.typingIntervals.get(userId);
    if (interval) {
      clearInterval(interval);
      this.typingIntervals.delete(userId);
    }
  }

  // Re-read the session file when we have no token in memory: a long-lived MCP
  // server started before `wechat-claude login` ran would otherwise report
  // "not logged in" for the rest of its life. Quiet, since this is polled.
  get isLoggedIn(): boolean {
    if (this.session === null) this.tryRestoreSession(true);
    return this.session !== null;
  }

  getUpdatesCursor(): string {
    return this.updatesCursor;
  }

  setUpdatesCursor(cursor: string): void {
    this.updatesCursor = cursor;
  }

  // Writes only this user's entry, merged into what is on disk: every MCP
  // server shares the file with the daemon, and writing back a whole in-memory
  // map would put stale tokens over the fresh ones the daemon just saved.
  trackContextToken(userId: string, token: string): void {
    this.contextTokens.set(userId, token);
    this.trackedHere.add(userId);
    const data = readContextTokensFile();
    if (data[userId] === token) return;
    data[userId] = token;
    const tmp = `${CONTEXT_TOKENS_FILE}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(WECHAT_DIR, { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, CONTEXT_TOKENS_FILE);
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }

  // The token to reply with. A process that receives messages itself (the
  // daemon) is never behind the file, so its own token stands — even if saving
  // it failed. Everyone else takes the file's: the daemon saves every
  // message's token there, while an MCP server only sees the messages routed
  // to it. A long-lived session that kept the token it first read replied on a
  // context WeChat had long since closed (ret -2), even after the user had
  // written again.
  private contextTokenFor(userId: string): string | undefined {
    if (this.trackedHere.has(userId)) return this.contextTokens.get(userId);
    // No fallback to memory: a token missing from the file was cleared there
    // on purpose (a new login), and the copy in memory is the dead one.
    return readContextTokensFile()[userId];
  }

  get baseUrl(): string {
    return this.session?.baseUrl ?? DEFAULT_BASE_URL;
  }

  private authHeaders(): Record<string, string> {
    if (!this.session) throw new Error("Not logged in");
    return {
      "Content-Type": "application/json",
      AuthorizationType: "ilink_bot_token",
      Authorization: `Bearer ${this.session.botToken}`,
      "X-WECHAT-UIN": generateUin(),
    };
  }

  async getQRCode(): Promise<QRCodeResponse> {
    const res = await fetch(
      `${DEFAULT_BASE_URL}/ilink/bot/get_bot_qrcode?bot_type=3`
    );
    if (!res.ok) throw new Error(`QR code request failed: ${res.status}`);
    return res.json() as Promise<QRCodeResponse>;
  }

  async pollQRCodeStatus(qrcode: string): Promise<QRCodeStatusResponse> {
    const res = await fetch(
      `${DEFAULT_BASE_URL}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
      {
        headers: { "iLink-App-ClientVersion": "1" },
      }
    );
    if (!res.ok) throw new Error(`QR status request failed: ${res.status}`);
    return res.json() as Promise<QRCodeStatusResponse>;
  }

  async login(
    onQRCode: (url: string) => void,
    onStatus: (status: string) => void
  ): Promise<void> {
    const qr = await this.getQRCode();
    onQRCode(qr.qrcode_img_content);

    const maxAttempts = 120;
    for (let i = 0; i < maxAttempts; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const status = await this.pollQRCodeStatus(qr.qrcode);

      if (status.status === "expired") {
        throw new Error("QR code expired, please try again");
      }

      onStatus(status.status);

      if (
        status.status === "confirmed" &&
        status.bot_token &&
        status.ilink_bot_id &&
        status.ilink_user_id
      ) {
        // Through setSession, which writes session.json. Assigning
        // this.session directly (as this did) left the token in the memory of
        // a CLI process that was about to exit: `wechat-claude login` said it
        // had saved the session, nothing was on disk, and the daemon refused
        // to start for want of a login that had in fact just succeeded.
        this.setSession({
          botToken: status.bot_token,
          ilinkBotId: status.ilink_bot_id,
          ilinkUserId: status.ilink_user_id,
          baseUrl: status.baseurl || DEFAULT_BASE_URL,
        });
        return;
      }
    }
    throw new Error("Login timed out");
  }

  async getUpdates(): Promise<WeixinMessage[]> {
    if (!this.session) throw new Error("Not logged in");

    const res = await fetch(`${this.baseUrl}/ilink/bot/getupdates`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        get_updates_buf: this.updatesCursor,
        base_info: BASE_INFO,
      }),
      signal: AbortSignal.timeout(40_000),
    });

    if (!res.ok) throw new Error(`getupdates failed: ${res.status}`);
    const data = (await res.json()) as GetUpdatesResponse;

    // Check both fields, expiry first: `ret ?? errcode` would pick a ret of 0
    // over an errcode of -14 and leave the expired session looking healthy.
    const codes = [data.ret, data.errcode].filter(
      (c): c is number => typeof c === "number"
    );
    if (codes.includes(-14)) {
      throw new Error(this.handleExpiredSession());
    }
    const errCode = codes.find((c) => c !== 0);
    if (errCode !== undefined) {
      throw new Error(
        `getupdates error ${errCode}${data.errmsg ? `: ${data.errmsg}` : ""}`
      );
    }

    if (data.get_updates_buf) {
      this.updatesCursor = data.get_updates_buf;
    }

    // The long poll came back OK: proof the token is still good right now.
    markLoginVerified();

    return data.msgs ?? [];
  }

  // Returns what was sent, chunk by chunk, with the server id of each when the
  // API reported one. The caller records them so a later quoted ("引用") reply
  // can be traced back to the session that wrote the quoted message — and to
  // the right chunk of it, since only one of them is what the user quoted.
  //
  // `onChunk` fires as each chunk lands, before the next is attempted. A long
  // reply is several messages, and if the third fails the first two are
  // already in the user's chat: throwing away their ids because the send as a
  // whole failed would leave messages that are quotable on screen and
  // unresolvable here.
  async sendText(
    toUserId: string,
    text: string,
    onChunk?: (chunk: SentChunk) => void
  ): Promise<SentChunk[]> {
    // Someone who wrote to another node: the reply goes back through it, on
    // its WeChat — this one has never heard of that user.
    if (isRemoteUser(toUserId)) {
      const result = await this.remoteSender(toUserId, { text });
      for (const chunk of result.chunks) onChunk?.(chunk);
      return result.chunks;
    }
    this.adoptNewerLogin();
    if (!this.session) throw new Error("Not logged in");

    const contextToken = this.contextTokenFor(toUserId);
    if (!contextToken) {
      throw new Error(
        `No context_token for user ${toUserId}. They must send a message first.`
      );
    }

    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += TEXT_LIMIT) {
      chunks.push(text.slice(i, i + TEXT_LIMIT));
    }

    const sent: SentChunk[] = [];
    for (const chunk of chunks) {
      const textItem: TextItem = { type: 1, text_item: { text: chunk } };
      const res = await fetch(`${this.baseUrl}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({
          msg: {
            from_user_id: "",
            to_user_id: toUserId,
            client_id: generateClientId(),
            message_type: 2,
            message_state: 2,
            context_token: contextToken,
            item_list: [textItem],
          },
          base_info: BASE_INFO,
        }),
      });

      if (!res.ok) throw new Error(`sendmessage failed: ${res.status}`);
      const raw = await this.readRaw(res);
      // A revoked token comes back as HTTP 200 with an error code in the
      // body; without this the send is reported as delivered and the reply
      // is simply lost.
      this.checkSendResponse(errorCodes(parseBody(raw)));
      const record: SentChunk = { text: chunk, messageId: sentMessageId(raw) };
      sent.push(record);
      onChunk?.(record);
      markLoginVerified();
    }
    return sent;
  }

  // The response body as text. Unreadable bodies are "" — an empty body is not
  // an error in itself, and the codes check treats it as "nothing to object to".
  private async readRaw(res: Response): Promise<string> {
    try {
      return await res.text();
    } catch {
      return "";
    }
  }

  private checkSendResponse(codes: number[], what = "sendmessage"): void {
    if (codes.includes(-14)) {
      throw new Error(this.handleExpiredSession());
    }
    if (what.startsWith("sendmessage") && codes.includes(-2)) {
      throw new Error(`${what}: ${CONTEXT_TOKEN_REJECTED}`);
    }
    const errCode = codes.find((c) => c !== 0);
    if (errCode !== undefined) {
      throw new Error(`${what} error ${errCode}`);
    }
  }

  async uploadMedia(
    filePath: string,
    toUserId: string,
    mediaType: number
  ): Promise<UploadedMedia> {
    if (!this.session) throw new Error("Not logged in");

    const plaintext = fs.readFileSync(filePath);
    const rawsize = plaintext.length;
    const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
    const aeskey = crypto.randomBytes(16);
    const filekey = crypto.randomBytes(16).toString("hex");
    const filesize = Math.ceil((rawsize + 1) / 16) * 16;

    const uploadRes = await fetch(`${this.baseUrl}/ilink/bot/getuploadurl`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aeskey.toString("hex"),
        base_info: BASE_INFO,
      }),
    });
    if (!uploadRes.ok)
      throw new Error(`getuploadurl failed: ${uploadRes.status}`);
    const uploadData = (await uploadRes.json()) as GetUploadUrlResponse;
    // The first authenticated call of an image send. Without this a revoked
    // token surfaces here as "no upload URL", leaving the dead credential in
    // place and the real reason unreported.
    this.checkSendResponse(errorCodes(uploadData), "getuploadurl");

    const fullUrl = uploadData.upload_full_url?.trim();
    let cdnUrl: string;
    if (fullUrl) {
      cdnUrl = fullUrl;
    } else if (uploadData.upload_param) {
      cdnUrl = `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadData.upload_param)}&filekey=${encodeURIComponent(filekey)}`;
    } else {
      throw new Error("getuploadurl returned no upload URL");
    }

    const cipher = crypto.createCipheriv("aes-128-ecb", aeskey, null);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

    const cdnRes = await fetch(cdnUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(ciphertext),
    });
    if (!cdnRes.ok)
      throw new Error(`CDN upload failed: ${cdnRes.status}`);

    const downloadParam = cdnRes.headers.get("x-encrypted-param");
    if (!downloadParam)
      throw new Error("CDN response missing x-encrypted-param header");

    return {
      downloadParam,
      aesKeyHex: aeskey.toString("hex"),
      fileSize: rawsize,
      ciphertextSize: ciphertext.length,
    };
  }

  // Returns the server ids of what it sent (caption first, if any, then the
  // image), for the same reason sendText does: a quote of an image reply has
  // only that id to go on.
  async sendImage(
    toUserId: string,
    filePath: string,
    caption?: string
  ): Promise<string[]> {
    if (isRemoteUser(toUserId)) {
      const result = await this.remoteSender(toUserId, { imagePath: filePath, caption });
      return [
        ...result.chunks.flatMap((c) => (c.messageId ? [c.messageId] : [])),
        ...result.imageIds,
      ];
    }
    this.adoptNewerLogin();
    if (!this.session) throw new Error("Not logged in");

    const contextToken = this.contextTokenFor(toUserId);
    if (!contextToken) {
      throw new Error(
        `No context_token for user ${toUserId}. They must send a message first.`
      );
    }

    const uploaded = await this.uploadMedia(filePath, toUserId, 1);
    const messageIds: string[] = [];

    if (caption) {
      const textItem: TextItem = { type: 1, text_item: { text: caption } };
      const textRes = await fetch(`${this.baseUrl}/ilink/bot/sendmessage`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({
          msg: {
            from_user_id: "",
            to_user_id: toUserId,
            client_id: generateClientId(),
            message_type: 2,
            message_state: 2,
            context_token: contextToken,
            item_list: [textItem],
          },
          base_info: BASE_INFO,
        }),
      });
      if (!textRes.ok)
        throw new Error(`sendmessage (caption) failed: ${textRes.status}`);
      const captionRaw = await this.readRaw(textRes);
      this.checkSendResponse(errorCodes(parseBody(captionRaw)));
      const captionId = sentMessageId(captionRaw);
      if (captionId) messageIds.push(captionId);

    }

    const imageItem = {
      type: 2,
      image_item: {
        media: {
          encrypt_query_param: uploaded.downloadParam,
          aes_key: Buffer.from(uploaded.aesKeyHex).toString("base64"),
          encrypt_type: 1,
        },
        mid_size: uploaded.ciphertextSize,
      },
    };

    const res = await fetch(`${this.baseUrl}/ilink/bot/sendmessage`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        msg: {
          from_user_id: "",
          to_user_id: toUserId,
          client_id: generateClientId(),
          message_type: 2,
          message_state: 2,
          context_token: contextToken,
          item_list: [imageItem],
        },
        base_info: BASE_INFO,
      }),
    });
    if (!res.ok) throw new Error(`sendmessage (image) failed: ${res.status}`);
    const raw = await this.readRaw(res);
    this.checkSendResponse(errorCodes(parseBody(raw)));
    const id = sentMessageId(raw);
    if (id) messageIds.push(id);
    markLoginVerified();
    return messageIds;
  }

  // Download and decrypt an incoming CDN media item (e.g. an image the user
  // sent). Writes the plaintext to outPathBase + sniffed extension and returns
  // the final path.
  async downloadMedia(media: CDNMedia, outPathBase: string): Promise<string> {
    const url = `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`CDN download failed: ${res.status}`);
    const ciphertext = Buffer.from(await res.arrayBuffer());
    const plaintext = decryptCdnMedia(
      ciphertext,
      media.aes_key,
      media.encrypt_type
    );
    const outPath = `${outPathBase}.${imageExtension(plaintext)}`;
    fs.writeFileSync(outPath, plaintext);
    return outPath;
  }

  async sendTyping(userId: string, typing: boolean): Promise<void> {
    // The typing bubble belongs to the node the user wrote to.
    if (isRemoteUser(userId)) return;
    if (!this.session) throw new Error("Not logged in");

    const ticket = await this.getTypingTicket(userId);
    if (!ticket) return;

    await fetch(`${this.baseUrl}/ilink/bot/sendtyping`, {
      method: "POST",
      headers: this.authHeaders(),
      body: JSON.stringify({
        ilink_user_id: userId,
        typing_ticket: ticket,
        status: typing ? 1 : 2,
        base_info: BASE_INFO,
      }),
    }).catch(() => {});
  }

  private async getTypingTicket(userId: string): Promise<string | null> {
    const cached = this.typingTickets.get(userId);
    if (cached && cached.expiry > Date.now()) return cached.ticket;

    const contextToken = this.contextTokenFor(userId);
    if (!contextToken) return null;

    try {
      const res = await fetch(`${this.baseUrl}/ilink/bot/getconfig`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({
          ilink_user_id: userId,
          context_token: contextToken,
          base_info: BASE_INFO,
        }),
      });

      if (!res.ok) return null;
      const data = (await res.json()) as GetConfigResponse;
      if (data.ret !== 0) return null;

      this.typingTickets.set(userId, {
        ticket: data.typing_ticket,
        expiry: Date.now() + 20 * 3600 * 1000,
      });
      return data.typing_ticket;
    } catch {
      return null;
    }
  }

  processMessages(msgs: WeixinMessage[]): PendingMessage[] {
    const newMessages: PendingMessage[] = [];

    for (const msg of msgs) {
      if (msg.message_type !== 1) continue;
      if (msg.message_state !== 2) continue;

      this.trackContextToken(msg.from_user_id, msg.context_token);

      const text = extractText(msg);
      if (!text) continue;

      // Same treatment as the daemon's loop: a quoted reply's text is the
      // quote bubble plus what the user typed, and only the latter is the
      // message.
      const quote = extractQuote(msg, text);

      const pending: PendingMessage = {
        id: msg.message_id,
        fromUserId: msg.from_user_id,
        text: quote?.body ?? text,
        contextToken: msg.context_token,
        timestamp: msg.create_time_ms,
        rawItems: msg.item_list,
        quote: quote
          ? {
              quotedText: quote.quotedText,
              quotedMessageId: quote.quotedMessageId,
              // Same as the daemon's path: without the timestamp a consumer
              // of processMessages gets a Quote that can never fall back.
              quotedAt: quote.quotedAt,
              fromText: quote.fromText,
            }
          : undefined,
      };

      newMessages.push(pending);
      this.pendingMessages.push(pending);
    }

    return newMessages;
  }

  consumePending(): PendingMessage[] {
    const msgs = [...this.pendingMessages];
    this.pendingMessages = [];
    return msgs;
  }

  peekPending(): PendingMessage[] {
    return [...this.pendingMessages];
  }

  startPolling(onMessages: (msgs: PendingMessage[]) => void): void {
    if (this.polling) return;
    this.polling = true;
    this.pollAbort = new AbortController();

    const poll = async (): Promise<void> => {
      while (this.polling && this.session) {
        try {
          const msgs = await this.getUpdates();
          const pending = this.processMessages(msgs);
          if (pending.length > 0) onMessages(pending);
        } catch (err) {
          if (!this.polling) break;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes(SESSION_EXPIRED)) {
            this.polling = false;
            break;
          }
          await new Promise((r) => setTimeout(r, 5000));
        }
      }
    };

    poll();
  }

  stopPolling(): void {
    this.polling = false;
    this.pollAbort?.abort();
    this.pollAbort = null;
  }

  logout(): void {
    this.stopPolling();
    this.session = null;
    this.updatesCursor = "";
    this.pendingMessages = [];
    this.forgetContextTokens();
    deleteContextTokensFile();
    this.clearSessionFile();
    clearLoginVerified();
  }


  getStatus(): {
    loggedIn: boolean;
    polling: boolean;
    pendingCount: number;
    trackedUsers: number;
  } {
    return {
      loggedIn: this.isLoggedIn,
      polling: this.polling,
      pendingCount: this.pendingMessages.length,
      trackedUsers: this.contextTokens.size,
    };
  }
}
