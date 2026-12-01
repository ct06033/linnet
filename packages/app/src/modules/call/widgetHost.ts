/**
 * W15 phase 2b — HOST-side widget driver for the embedded Element Call
 * iframe, against the real matrix-widget-api v1.x stable wire contract
 * (verified 2026-11-20 against the shipped Element Call v0.28.2 bundle AND
 * the real matrix-widget-api 1.20 PostmessageTransport, live against Synapse:
 * envelope {api:"fromWidget"|"toWidget", widgetId, requestId, action, data},
 * responses echo requestId+action with respond:true. MSC2974 negotiation.)
 *
 * Handled from-widget actions:
 *   supported_api_versions        → our advertised version list (see SCOPE)
 *   capabilities / msc2974        → grant (trusted own-widget model, as Element hosts)
 *   content_loaded                → ack
 *   send_event (state_key?, delay?)→ js-sdk sendEvent/sendStateEvent in our room
 *   send_to_device                → js-sdk sendToDevice
 *   get_openid                    → OpenID token minted via the HS /loginToken
 *                                   endpoint → EC then POSTs same-origin /get_token
 *                                   to lk-jwt itself (verified live 2026-11-20)
 *   msc4515 get_rtc_transports    → {rtc_transports} from /rtc/transports
 * Pushes to-widget:
 *   capabilities (post-grant notification)
 *   update_state (MSC2762)        → m.call.member backfill on start + every
 *                                   live room-state change, so the widget
 *                                   sees who else joined/left the call
 *
 * SCOPE (honest, and deliberate): we do NOT advertise org.matrix.msc4533,
 * so Element Call uses the legacy OpenID flow for LiveKit tokens and its own
 * delay_* body fields for delayed leave — the path our Balthazar infra was
 * verified against (same-origin /get_token → lk-jwt FULL_ACCESS). MSC4533
 * host delegation (rtc_livekit_get_token / delegate_delayed_leave) would be a
 * later hardening, not needed for a working call. TURN (msc3846) is not
 * advertised: LiveKit SFUs relay media themselves, no TURN creds are involved.
 */
import type { MatrixClient } from "matrix-js-sdk";
import { RoomStateEvent } from "matrix-js-sdk";

export interface WidgetHostOptions {
  client: MatrixClient;
  roomId: string;
  widgetId: string;
  iframe: HTMLIFrameElement;
  origin: string;
  /** W21 item 10: fired on ANY genuine widget-side message — proof the
   *  Element Call page loaded and its transport is alive. The stage uses it
   *  to disarm its unreachable-service watchdog (no more silent blank frame). */
  onActivity?: () => void;
}

/** What we advertise in supported_api_versions. msc4533/3846 intentionally absent — see SCOPE. */
export const HOST_API_VERSIONS = [
  "0.0.1",
  "0.0.2",
  "org.matrix.msc2762",
  "org.matrix.msc2762_update_state",
  "org.matrix.msc2974",
  "org.matrix.msc4515",
];

/** Capabilities we're willing to grant to our own trusted call widget. */
const GRANTABLE = new Set([
  "m.always_on_screen",
  "m.sticker",
  "org.matrix.msc2877.send_state",
  "org.matrix.msc2876.read_events",
  "org.matrix.msc4157.send.delayed_event",
  "org.matrix.msc4407.send.sticky_event",
  "org.matrix.msc4407.receive.sticky_event",
]);

export const CALL_MEMBER_EVENT = "m.call.member";
// The REAL event type for call membership (js-sdk EventType.GroupCallMemberPrefix).
// "m.call.member" is the content key inside it — W17 conflated the two, so the
// m.call.member backfill never found anything and EC's roomStateSynced gate
// (first update_state push) never resolved (W25c deadlock).
export const GROUP_CALL_MEMBER_EVENT = "org.matrix.msc3401.call.member";

interface WireMessage {
  api?: string;
  widgetId?: string;
  requestId?: string;
  action?: string;
  data?: Record<string, unknown>;
  response?: unknown;
  error?: unknown;
}

export function startWidgetHost(opts: WidgetHostOptions): { stop: () => void } {
  const send = (msg: Record<string, unknown>): void => {
    try {
      opts.iframe.contentWindow?.postMessage(msg, opts.origin);
    } catch {
      /* iframe gone */
    }
  };
  let reqSeq = 0;
  /** Responses to OUR host-initiated requests route here (the widget's
   *  transport.reply echoes our envelope, api stays "toWidget"). */
  const hostPending = new Map<string, (msg: WireMessage) => void>();
  /** Host→widget push (toWidget direction, per PostmessageTransport wire shape). */
  const pushToWidget = (action: string, data: Record<string, unknown>): void => {
    send({ api: "toWidget", widgetId: opts.widgetId, requestId: `linnet-${++reqSeq}`, action, data });
  };
  /** Response = the request echoed back verbatim plus a `response` payload
   *  (PostmessageTransport.handleMessage branches on ev.data.response). */
  const respond = (m: WireMessage, data: Record<string, unknown>): void => {
    send({ ...m, response: data });
  };
  const fail = (m: WireMessage, message: string): void => {
    send({
      ...m,
      response: { error: { code: "org.matrix.widgets.UnknownAction", message, details: {} } },
    });
  };

  const onMessage = (ev: MessageEvent): void => {
    const m = ev.data as WireMessage | null;
    if (!m || typeof m !== "object" || typeof m.action !== "string") return;
    // W25c: a message WITH a response payload is either an answer to one of
    // our host-initiated requests (route to its callback) or loopback noise —
    // never a request to re-answer (W21 recursion guard preserved).
    if (m.response !== undefined || m.error !== undefined) {
      const cb = m.requestId ? hostPending.get(m.requestId) : undefined;
      if (cb) {
        hostPending.delete(m.requestId!);
        cb(m);
      }
      return;
    }
    if (m.api === "toWidget") return; // our own pushes echoed back by the widget
    // W21 item 10 (prod harness catch #2): a response is the request echoed
    // with `response`/`error` appended. Loopback setups (and sloppily-routed
    // real hosts) redeliver it to US — re-answering our own reply is an
    // infinite synchronous recursion. Only answer REQUESTS.
    if (!m.api || m.api === "widget_api") {
      // Legacy handshake (pre-fromWidget envelope): both sides use it at start.
      if (m.action === "widget_api_request") {
        send({ ...m, response: { supported: ["toWidget", "toHost", "mobile.android"] } });
      }
      return;
    }
    if (m.api !== "fromWidget") return;
    if (m.widgetId !== opts.widgetId) return;
    opts.onActivity?.();

    const d = (m.data ?? {}) as Record<string, unknown>;
    switch (m.action) {
      case "supported_api_versions":
        // THE item-10 root cause: matrix-widget-api reads r.supported_versions
        // (WidgetApi.getClientVersions) — returning {versions} left it
        // undefined, the lib threw `v.includes is not a function` during
        // Element Call's start(), and the iframe stayed blank forever.
        // 9/9 unit tests never noticed because they asserted our own shape.
        respond(m, { supported_versions: HOST_API_VERSIONS });
        return;

      case "capabilities":
      case "org.matrix.msc2974.request_capabilities": {
        const list = Array.isArray(d["capabilities"]) ? (d["capabilities"] as unknown[]) : [];
        const given = list.filter((c): c is string => typeof c === "string" && isGrantable(c));
        for (const c of given) granted.add(c);
        const union = [...granted];
        respond(m, { updated: union });
        // W25c: push ALL subscribed state (EC gates startup on the first
        // update_state, not just call-member events).
        backfillStateFor(list as string[]);
        return;
      }

      case "content_loaded":
        respond(m, {});
        // W25c (the real "group calls never connect" fix): matrix-widget-api
        // 1.20's WidgetApi only emits "ready" once the HOST drives
        // negotiation — element-call's matryoshka client awaits it, so a purely
        // reactive host deadlocks the iframe on its loading screen forever.
        // Mirrors ClientWidgetApi: capabilities request → grant → notify.
        beginCapabilities();
        return;

      case "send_event": {
        const type = String(d["type"] ?? "");
        const content = (d["content"] ?? {}) as Record<string, unknown>;
        const roomId = typeof d["room_id"] === "string" ? d["room_id"] : opts.roomId;
        if (roomId !== opts.roomId) {
          fail(m, "widget may only write its own room");
          return;
        }
        void (typeof d["state_key"] === "string"
          ? (opts.client.sendStateEvent as unknown as (roomId: string, type: string, content: object, key: string) => Promise<{ event_id: string }>)(
              roomId, type, content, d["state_key"],
            )
          : (opts.client.sendEvent as unknown as (roomId: string, type: string, content: object) => Promise<{ event_id: string }>)(
              roomId, type, content,
            )
        )
          .then((r) => respond(m, { room_id: roomId, event_id: r.event_id }))
          .catch((err: unknown) => fail(m, String((err as Error)?.message ?? err)));
        return;
      }

      case "send_to_device": {
        const type = String(d["type"] ?? "");
        const messages = (d["messages"] ?? {}) as Record<string, Record<string, unknown>>;
        void (opts.client.sendToDevice as unknown as (type: string, msgs: Record<string, Record<string, unknown>>, append?: boolean) => Promise<unknown>)(
          type, messages, Boolean(d["ephemeral"]),
        )
          .then(() => respond(m, {}))
          .catch((err: unknown) => fail(m, String((err as Error)?.message ?? err)));
        return;
      }

      case "get_openid": {
        void (opts.client as unknown as {
          getOpenIdToken: () => Promise<{ access_token: string; expires_in: number; matrix_server_name: string; token_type: string }>;
        })
          .getOpenIdToken()
          .then((t) =>
            respond(m, {
              state: "allowed",
              access_token: t.access_token,
              token_type: t.token_type ?? "Bearer",
              expires_in: t.expires_in,
              matrix_server_name: t.matrix_server_name,
            }),
          )
          .catch((err: unknown) => fail(m, String((err as Error)?.message ?? err)));
        return;
      }

      case "org.matrix.msc4515.get_rtc_transports": {
        void (async () => {
          const http = (opts.client as unknown as {
            http: { authedRequest<T>(method: string, path: string, qs?: object, data?: object, opts?: { prefix?: string }): Promise<T> };
          }).http;
          type Body = { transports?: unknown[]; rtc_transports?: unknown[] };
          let data: Body | null = null;
          for (const [prefix, path] of [
            ["/_matrix/client/v1", "/rtc/transports"],
            ["/_matrix/client/unstable", "/org.matrix.msc4143/rtc/transports"],
          ] as Array<[string, string]>) {
            try {
              data = await http.authedRequest<Body>("GET", path, undefined, undefined, { prefix });
              if (data) break;
            } catch {
              data = null;
            }
          }
          respond(m, { rtc_transports: data?.transports ?? data?.rtc_transports ?? [] });
        })().catch((err: unknown) => fail(m, String((err as Error)?.message ?? err)));
        return;
      }

      default:
        fail(m, `unsupported action: ${m.action}`);
    }
  };


  const granted = new Set<string>();
  // Static grants + the MSC2762 event/state_event/message/to_device patterns
  // Element Call requests for its membership traffic (granted per the same
  // trusted-own-widget model Element Web uses).
  const isGrantable = (c: string): boolean =>
    GRANTABLE.has(c) ||
    /^org\.matrix\.msc2762\.(send|receive)\.(state_event|event|message|to_device_message)(:.*)?$/.test(c) ||
    /^org\.matrix\.msc2877\./.test(c);

  /**
   * W25d: update_state payload per matrix-widget-client/embedded.js —
   * data.state = array of RAW state events (room_id REQUIRED: the widget
   * drops entries for other rooms). Prefer MatrixEvent.toJSON(); fall back to
   * assembling from the accessors (test doubles / older events).
   */
  const rawStateEvent = (
    ev: { getType?: () => string; getStateKey?: () => string; getContent: () => unknown; getSender?: () => string | undefined; toJSON?: () => Record<string, unknown> },
    type: string,
    key: string,
  ): Record<string, unknown> => {
    if (typeof ev.toJSON === "function") {
      const raw = ev.toJSON();
      if (raw && typeof raw === "object" && raw.type) return { room_id: opts.roomId, ...raw };
    }
    return {
      type,
      state_key: key,
      content: ev.getContent(),
      room_id: opts.roomId,
      ...(ev.getSender ? { sender: ev.getSender() } : {}),
    };
  };
  const pushStateBatch = (entries: Array<Record<string, unknown>>): void => {
    if (entries.length === 0) return;
    pushToWidget("update_state", { state: entries });
  };

  const stateEventContent = (ev: { getContent: () => unknown; getStateKey?: () => string }): { content: unknown; key: string } => ({
    content: ev.getContent(),
    key: typeof ev.getStateKey === "function" ? ev.getStateKey() : "",
  });

  /**
   * Push current room state for every event type the widget subscribed to
   * (MSC2762 receive.state_event:<type> capability patterns). EC's
   * RoomWidgetClient gates startup on receiving at least ONE update_state
   * action, and its subscription list always includes m.room.create /
   * m.room.member — so this is what unblocks the call UI (W25c).
   */
  const backfillStateFor = (requestedCaps: string[]): void => {
    const types = new Set<string>();
    for (const c of requestedCaps) {
      const m = /^org\.matrix\.msc2762\.receive\.(?:state_event|event|message):([^#*]+)/.exec(c);
      if (m) types.add(m[1]);
    }
    types.add(GROUP_CALL_MEMBER_EVENT);
    types.add(CALL_MEMBER_EVENT); // legacy spelling, for widgets keyed the old way
    const room = opts.client.getRoom(opts.roomId);
    const entries: Array<Record<string, unknown>> = [];
    for (const type of types) {
      const evs = (room?.currentState?.getStateEvents?.(type) ?? []) as unknown as Array<{
        getType?: () => string;
        getContent: () => unknown;
        getStateKey?: () => string;
        getSender?: () => string | undefined;
        toJSON?: () => Record<string, unknown>;
      }>;
      for (const ev of evs) {
        const { content, key } = stateEventContent(ev);
        entries.push(rawStateEvent(ev, type, key));
      }
    }
    pushStateBatch(entries);
  };

  // W25c: host-driven capability negotiation (see content_loaded case).
  // Retries cover the race where our request lands before the widget's
  // transport.start() has registered its listener (early pushes are lost).
  let capsStarted = false;
  const capsTimers: ReturnType<typeof setTimeout>[] = [];
  const beginCapabilities = (): void => {
    const ask = (): void => {
      const rid = `linnet-caps-${++reqSeq}`;
      hostPending.set(rid, (resp) => {
        if (resp.error) return; // widget-initiated negotiation already finished
        const data = (resp.response ?? {}) as { capabilities?: unknown };
        const requested = Array.isArray(data.capabilities)
          ? (data.capabilities.filter((c) => typeof c === "string") as string[])
          : [];
        const given = requested.filter(isGrantable);
        for (const c of given) granted.add(c);
        // notify_capabilities: what Element sends after validating; the widget
        // (MSC2871 not advertised) may already be ready — the notify is an
        // acked no-op then, and the grant is recorded for our replies anyway.
        pushToWidget("notify_capabilities", { requested, approved: [...granted] });
        backfillStateFor(requested);
      });
      send({ api: "toWidget", widgetId: opts.widgetId, requestId: rid, action: "capabilities", data: {} });
    };
    if (capsStarted) return;
    capsStarted = true;
    ask();
    capsTimers.push(setTimeout(ask, 4000), setTimeout(ask, 9000));
  };

  // Live m.call.member changes → update_state pushes (remote joins/leaves).
  const onRoomState = (event: unknown, state?: { roomId?: string }): void => {
    if (state && state.roomId && state.roomId !== opts.roomId) return;
    const ev = event as { getType?: () => string; getContent: () => unknown; getStateKey?: () => string };
    try {
      if (ev.getType?.() === GROUP_CALL_MEMBER_EVENT || ev.getType?.() === CALL_MEMBER_EVENT) {
        const { content, key } = stateEventContent(ev);
        pushStateBatch([rawStateEvent(ev as never, ev.getType!(), key)]);
      }
    } catch {
      /* malformed event — ignore */
    }
  };
  opts.client.on(RoomStateEvent.Events, onRoomState as never);

  window.addEventListener("message", onMessage);
  // Kick the legacy handshake the way Element hosts do (idempotent if the
  // widget started first).
  const hs = { api: "widget_api", action: "widget_api_request", requestId: `linnet-${Date.now()}`, data: { supported: ["action.capabilities"] } };
  send(hs);
  return {
    stop: () => {
      for (const t of capsTimers) clearTimeout(t);
      hostPending.clear();
      window.removeEventListener("message", onMessage);
      try {
        opts.client.off(RoomStateEvent.Events, onRoomState as never);
      } catch {
        /* client gone */
      }
    },
  };
}
