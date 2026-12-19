import { createServer } from "http";
import next from "next";
import { Server as SocketIOServer } from "socket.io";
// Relative import (not the "@/..." alias) -- server.ts runs directly via
// tsx from the project root, outside the alias resolution the rest of the
// app relies on.
import { sweepScheduledMessages } from "./src/lib/scheduled-messages/sweep";
import { sweepScheduledBroadcasts } from "./src/lib/broadcasts/sweep";
import { sweepWebsiteKnowledge, retryFailedKnowledge } from "./src/lib/ai/knowledge-sweep";
import { sweepIdleConversations } from "./src/lib/ai/idle-close";
import { sweepStaffWaits } from "./src/lib/ai/staff-wait-sweep";
import { sweepAdminChatBriefs } from "./src/lib/admin-chat/brief-sweep";
import { sweepScheduledReports } from "./src/lib/reports/schedule/sweep";
import { sweepReportAlerts } from "./src/lib/reports/alerts/sweep";
import { sweepSocialConnections } from "./src/lib/meta/social-health-sweep";
import { takeFollowerSnapshots } from "./src/lib/meta/social-insights";
import { sweepScheduledPosts } from "./src/lib/meta/social-publish";
import { sendDueConversions } from "./src/lib/meta-ads/conversions";
import { snapshotAdInsights } from "./src/lib/ads/insights-snapshots";
import { sweepAutoTags } from "./src/lib/ai/auto-tag";
import { sweepGoogleSheetImports } from "./src/lib/google/sheet-sync";
import { sweepTwoWaySheets } from "./src/lib/google/sheet-two-way";
import { sweepSheetRouting } from "./src/lib/google/sheet-routing";
import { sweepGoogleHealth } from "./src/lib/google/oauth";
import { sweepGmailInboxes } from "./src/lib/google/gmail";
import { sweepGoogleCalendars } from "./src/lib/google/calendar";
import { sweepGoogleForms } from "./src/lib/google/forms";
import { trainPendingKnowledge } from "./src/lib/ai/train-pending";
import { sweepMicrosoftSubscriptions } from "./src/lib/email/microsoft/graph";
import { sweepPhonePePayments } from "./src/lib/payments/phonepe-reconcile";
import { sweepStaleOffers } from "./src/lib/agents/advance-offers";
import { ensureDataStoreColumns } from "./src/lib/data-store/schema";
import { ensureEmailColumns } from "./src/lib/email/schema";
import { ensureAiMetaColumn } from "./src/lib/ai/reply-sources";
import { attachLiveVoiceServer } from "./src/lib/ai/live-voice-server";
import { loadLiveVoiceContext } from "./src/lib/ai/live-voice-context";
import { isClientGone } from "./src/lib/net/client-gone";
import { attachAccountNamespace, socketCorsOrigin } from "./src/lib/realtime-server";
import { attachWebChatNamespace } from "./src/lib/webchat/realtime";
import { sweepExpiredWebChatSessions } from "./src/lib/webchat/session";
import { installDevSendGuard, isDevelopment } from "./src/lib/dev/send-guard";
import { installOutboundTimeout } from "./src/lib/net/outbound-timeout";
import { installGraphTokenHeader } from "./src/lib/net/graph-token-header";
import { runWithRequestId } from "./src/lib/net/log-context";
import { installErrorCapture } from "./src/lib/errors/record";
import { sweepErrorAlerts } from "./src/lib/errors/alert-sweep";
import { singleFlight } from "./src/lib/jobs/single-flight";
import { startAuditHousekeeping } from "./src/lib/audit/jobs";
import { checkStartupEnv, isDevServer } from "./src/lib/security/startup-check";

// Development mode only when asked for by name — see isDevServer for what
// an unset NODE_ENV used to turn on in production.
const dev = isDevServer(process.env);
// And say so to the rest of the process. A custom server's next() does
// not set NODE_ENV, and the session cookie's name (auth.ts, proxy.ts,
// the heartbeat) is chosen from it — left unset, a production server
// would look for the development cookie name.
if (!process.env.NODE_ENV) {
  (process.env as Record<string, string | undefined>).NODE_ENV = dev ? "development" : "production";
}

const hostname = process.env.HOSTNAME ?? "localhost";
const port = parseInt(process.env.PORT ?? "3000", 10);

/**
 * Which network interface to accept connections on.
 *
 * ── Why this is not simply "all of them" ────────────────────────────
 *
 * `listen(port)` with no host binds to every interface, so the app was
 * reachable on the server's public address as well as on loopback. A
 * firewall rule was the only thing standing between the internet and a
 * direct connection to Node — `ss` showed `*:3000`, and it was the UFW
 * default-deny alone that made that harmless.
 *
 * One rule is a thin place to keep a whole application. The cost of a
 * mistake there is not "port 3000 is open": nginx is what sets
 * `X-Real-IP` and strips whatever the caller claimed, so a request that
 * reaches Node without passing through nginx carries headers the caller
 * wrote. Every rate limit in this app is keyed on that value (see
 * src/lib/net/client-ip.ts), and so is every address a user sees on
 * their Sessions screen. Bypassing nginx does not just skip a proxy; it
 * hands the caller the identity the limiter counts.
 *
 * Binding to loopback means the kernel refuses that connection whether
 * or not the firewall is configured, so the two protections fail
 * independently instead of together.
 *
 * nginx proxies to `http://127.0.0.1:3000`, so this changes nothing
 * about how real traffic arrives. BIND_HOST exists for the deployment
 * where it must differ — a container, or a proxy on another host —
 * which then has to be a decision somebody makes rather than a default
 * nobody noticed.
 */
const bindHost = process.env.BIND_HOST ?? (dev ? "localhost" : "127.0.0.1");

// Every console.error is also kept in app_errors, redacted and counted, so
// errors are seen in Settings → Errors instead of only the pm2 log
// (src/lib/errors/record.ts).
installErrorCapture();

// Log unhandled rejections with full stack so bugs are easy to find.
process.on("unhandledRejection", (reason) => {
  console.error(
    "[unhandledRejection]",
    reason instanceof Error ? reason.stack : reason,
  );
});

// A caller who hung up is not a crash. Ordinary disconnects used to
// arrive here — see src/lib/net/client-gone.ts — which forced this
// handler to be lenient about everything, including real faults. They
// are handled at the socket now, so anything that still reaches this
// point is a surprise and gets logged as one.
process.on("uncaughtException", (err) => {
  if (isClientGone(err)) return;
  console.error("[uncaughtException]", err.stack ?? err);
});

const app = next({ dev, hostname, port, webpack: true });
const handle = app.getRequestHandler();

app.prepare().then(() => {
  // Refuse to serve with secrets that would make sessions forgeable or
  // stored tokens readable (src/lib/security/startup-check.ts). Here,
  // after prepare(), because that is when Next has loaded .env.local /
  // .env.production — checked any earlier, a correctly configured server
  // would look empty. Names the variable, never its value, and exits
  // once: pm2 shows the reason in its log.
  {
    const { errors, warnings } = checkStartupEnv(process.env);
    for (const w of warnings) console.warn(`[startup] WARNING: ${w}`);
    if (errors.length > 0) {
      for (const e of errors) console.error(`[startup] ${e}`);
      console.error("[startup] Refusing to start in production until the variables above are fixed.");
      process.exit(1);
    }
  }
  // A laptop (APP_ENV=development in .env.local) sends nothing to real
  // people — see src/lib/dev/send-guard.ts. Installed here, after Next has
  // read .env.local. A no-op on every production server.
  installDevSendGuard();
  // Every outgoing request without its own signal gets a deadline, so a
  // provider that stops answering cannot hang a send or a job for ever
  // (src/lib/net/outbound-timeout.ts).
  installOutboundTimeout();
  // Meta tokens go in an Authorization header, never in the address that
  // logs and error messages copy (src/lib/net/graph-token-header.ts).
  installGraphTokenHeader();
  const httpServer = createServer((req, res) => runWithRequestId(() => {
    // Listen for the abort before handing the request on.
    //
    // When a browser abandons a request, Node emits an error on the
    // request object. With no listener attached, that error has nowhere
    // to go but `uncaughtException` — which is precisely the stack the
    // production log was full of. Attaching a listener is the whole fix;
    // there is nothing to do about a caller who has already left.
    req.on("error", (err) => {
      if (!isClientGone(err)) console.error("[request]", err);
    });
    res.on("error", (err) => {
      if (!isClientGone(err)) console.error("[response]", err);
    });

    // Next.js parses the URL itself (WHATWG URL). The legacy url.parse()
    // used here before printed DEP0169 on every start and is the parser
    // Node flags for security problems.
    // Run inside a short request id, which every log line it writes
    // carries (src/lib/net/log-context.ts).
    handle(req, res);
  }));

  // Connections that fail before they are a request at all: a socket
  // dropped mid-handshake, or a malformed request line. Node's default
  // is to destroy the socket and, in some cases, surface the error
  // globally. A dropped connection is simply closed; anything else is
  // told plainly that it was malformed, so a broken client sees a real
  // answer instead of silence.
  httpServer.on("clientError", (err, socket) => {
    if (isClientGone(err) || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
  });

  const io = new SocketIOServer(httpServer, {
    // Same-origin unless a site URL says otherwise — never "*"
    // (src/lib/realtime-server.ts).
    cors: {
      origin: socketCorsOrigin(process.env),
      methods: ["GET", "POST"],
    },
  });

  // Expose io globally so API routes can emit events
  (global as unknown as { io: SocketIOServer }).io = io;

  // Real-time voice console. A raw WebSocket rather than a socket.io
  // channel: this carries continuous binary audio, where socket.io's
  // framing and acknowledgement machinery is overhead in the one place
  // latency is audible. It claims only its own path and ignores every
  // other upgrade, so socket.io's own handshake is untouched.
  attachLiveVoiceServer(httpServer, loadLiveVoiceContext);

  // Every connection to the staff namespace presents a signed ticket
  // from /api/realtime/ticket, is placed in the one account room the
  // ticket names, and is closed after a bounded lifetime so it has to be
  // re-admitted — see src/lib/realtime-server.ts.
  attachAccountNamespace(io);

  // Visitors chatting from a business's website. A namespace of its own,
  // with its own admission check, so a visitor can never reach a staff
  // room — see src/lib/webchat/realtime.ts.
  attachWebChatNamespace(io);

  httpServer.listen(port, bindHost, () => {
    // Says the interface, not just the port, so a deployment that has
    // been opened up says so in its own first line of log.
    console.log(`> Ready on http://${hostname}:${port} (bound to ${bindHost})`);
  });

  // The audit log's own upkeep (boot event, partitions, replay). It sends
  // nothing, so it runs on development servers too.
  startAuditHousekeeping(process.env.GIT_COMMIT ?? null);

  // Background jobs send to customers and change data. On a laptop
  // (APP_ENV=development) they would do it from whatever database the
  // laptop points at — so there they run only with DEV_RUN_JOBS=1.
  const runJobs = !isDevelopment(process.env) || process.env.DEV_RUN_JOBS === "1";
  if (!runJobs) console.warn("[DEV] Background jobs are off on this development server. DEV_RUN_JOBS=1 to run them.");
  // Each job starts a few seconds after the one before: started together,
  // a dozen sweeps hit the database in the same second every minute and
  // the Inbox's own requests queued behind them.
  let jobSlot = 0;
  const every = (fn: () => void, ms: number) => {
    if (!runJobs) return undefined;
    const offset = (jobSlot++ * 4_000) % Math.min(ms, 60_000);
    return setTimeout(() => setInterval(fn, ms), offset);
  };
  // Sweeps without a guard of their own: a slow run is never overlapped.
  const websiteKnowledgeOnce = singleFlight(sweepWebsiteKnowledge);
  const gmailOnce = singleFlight(sweepGmailInboxes);
  const calendarsOnce = singleFlight(sweepGoogleCalendars);
  const sheetImportsOnce = singleFlight(sweepGoogleSheetImports);
  const formsOnce = singleFlight(sweepGoogleForms);
  const twoWayOnce = singleFlight(sweepTwoWaySheets);
  const trainOnce = singleFlight(trainPendingKnowledge);
  // Sources that could not be read, tried again at 10 minutes, 1 hour, 6 hours (sync-retry.ts).
  const retryKnowledgeOnce = singleFlight(retryFailedKnowledge);
  const staleOffersOnce = singleFlight(sweepStaleOffers);
  const broadcastsOnce = singleFlight(sweepScheduledBroadcasts);

  // Scheduled Instagram / Facebook posts: claimed with SKIP LOCKED, so a
  // post is never published twice (src/lib/meta/social-publish.ts).
  const socialPostsOnce = singleFlight(sweepScheduledPosts);
  every(() => {
    socialPostsOnce().catch((err) => {
      console.error("[social-publish] sweep failed:", err);
    });
  }, 60_000);

  // Viral-reel guard: automatic private replies waiting for this hour's
  // budget (Meta: 750 per hour per account / Page), best first
  // (src/lib/meta/private-reply-queue.ts). Loaded on demand so nothing in
  // its import graph can stop start-up.
  const privateReplyQueueOnce = singleFlight(() => import("./src/lib/meta/private-reply-queue").then((m) => m.drainPrivateReplyQueue()));
  every(() => {
    privateReplyQueueOnce().catch((err) => {
      console.error("[private-reply-queue] sweep failed:", err);
    });
  }, 60_000);

  // Results sent back to Meta (src/lib/meta-ads/conversions.ts): retries
  // with back-off; a row is claimed before sending, so never sent twice.
  // Our own daily copy of ad spend (Meta deletes history): every 6 hours.
  const adSnapshotsOnce = singleFlight(() => snapshotAdInsights());
  every(() => {
    adSnapshotsOnce().catch((err) => {
      console.error("[ad-snapshots] sweep failed:", err);
    });
  }, 6 * 60 * 60_000);

  // An error that keeps happening is pushed to whoever can act on it
  // (src/lib/errors/alert-sweep.ts).
  const errorAlertsOnce = singleFlight(() => sweepErrorAlerts());
  every(() => {
    errorAlertsOnce().catch((err) => {
      console.error("[app-errors] alert sweep failed:", err);
    });
  }, 5 * 60_000);

  // "Time-based" automations: a due slot is claimed in automation_time_runs,
  // then run (src/lib/automations/time-based-sweep.ts). Loaded on demand.
  // Knowledge entries ending within 7 days: one push to owners/admins per
  // entry and end date (src/lib/ai/knowledge-insights/expiry.ts). Loaded on demand.
  // Then, at most once a day, end dates written inside old entries are noted for the owner to review
  // (validity-scan.ts); a failure there never stops the expiry notice.
  const knowledgeExpiryOnce = singleFlight(async () => {
    const notified = await import("./src/lib/ai/knowledge-insights/expiry").then((m) => m.runKnowledgeExpiryNotices());
    await import("./src/lib/ai/knowledge-insights/validity-scan")
      .then((m) => m.runValidityScanDaily())
      .catch((err) => console.error("[knowledge-validity] daily scan failed:", err));
    return notified;
  });
  every(() => {
    knowledgeExpiryOnce().catch((err) => {
      console.error("[knowledge-expiry] sweep failed:", err);
    });
  }, 6 * 3_600_000);

  // Automation runs waiting on a "wait" or "wait for outcome" step: resumed
  // here every minute (src/lib/automations/resume-due.ts), so no outside
  // pinger is needed. Claimed row by row, so never run twice.
  const resumeRunsOnce = singleFlight(() => import("./src/lib/automations/resume-due").then((m) => m.resumeDueAutomationRuns()));
  every(() => {
    resumeRunsOnce().catch((err) => {
      console.error("[automations] resume sweep failed:", err);
    });
  }, 60_000);

  const timeBasedOnce = singleFlight(() => import("./src/lib/automations/time-based-sweep").then((m) => m.sweepTimeBasedAutomations()));
  every(() => {
    timeBasedOnce().catch((err) => {
      console.error("[time-based] sweep failed:", err);
    });
  }, 60_000);

  // Lead AI agent (src/lib/lead-agent/sweep.ts): only workspaces that switched
  // it on are touched; every action is claimed in its log first. Loaded on demand.
  const leadAgentOnce = singleFlight(() => import("./src/lib/lead-agent/sweep").then((m) => m.sweepLeadAgent()));
  every(() => {
    leadAgentOnce().catch((err) => {
      console.error("[lead-agent] sweep failed:", err);
    });
  }, 5 * 60_000);

  // Lead AI "ask the owner when stuck" (src/lib/lead-agent/decisions/sweep.ts): batches, snoozes, escalation and the safe
  // defaults of open questions. Only workspaces with an open question are touched. Loaded on demand.
  const leadDecisionsOnce = singleFlight(() => import("./src/lib/lead-agent/decisions/sweep").then((m) => m.sweepDecisions()));
  every(() => {
    leadDecisionsOnce().catch((err) => {
      console.error("[lead-decisions] sweep failed:", err);
    });
  }, 60_000);

  // Members' stored alerts are kept 90 days (src/lib/notifications/member-notifications.ts): daily, and once shortly
  // after start-up (a server restarted every few days would otherwise never reach its first daily run). WHERE created_at < cutoff.
  const purgeMemberAlerts = () => {
    import("./src/lib/notifications/member-notifications")
      .then((m) => m.purgeOldAlerts())
      .catch((err) => {
        console.error("[member-alerts] clean-up failed:", err);
      });
  };
  every(purgeMemberAlerts, 24 * 60 * 60_000);
  if (runJobs) setTimeout(purgeMemberAlerts, 10 * 60_000).unref();

  // Wrong-guess counters of the form confirmation lookup are kept 7 days (the lock itself lasts 24 hours): same rhythm.
  const purgeLookupFailures = () => {
    import("./src/lib/data-store/confirmation-lockout")
      .then((m) => m.purgeOldLookupFailures())
      .catch((err) => {
        console.error("[form-lookup] clean-up failed:", err);
      });
  };
  every(purgeLookupFailures, 24 * 60 * 60_000);
  if (runJobs) setTimeout(purgeLookupFailures, 11 * 60_000).unref();

  const conversionsOnce = singleFlight(() => sendDueConversions());
  every(() => {
    conversionsOnce().catch((err) => {
      console.error("[conversions] sweep failed:", err);
    });
  }, 60_000);

  // Scheduled/recurring conversation messages -- sends run from right here,
  // in this always-on process (PM2 keeps it alive), instead of depending on
  // an external cron job being set up. Runs every minute for as long as the
  // server is up; a brief failure (e.g. a DB blip) just gets retried on the
  // next tick.
  every(() => {
    sweepScheduledMessages().catch((err) => {
      console.error("[scheduled-messages] sweep interval failed:", err);
    });
  }, 60_000);

  // Scheduled/recurring broadcasts -- same always-on-process pattern as
  // above, just a separate sweep since broadcasts and per-conversation
  // scheduled messages are unrelated tables with different send loops.
  every(() => {
    broadcastsOnce().catch((err) => {
      console.error("[broadcasts] sweep interval failed:", err);
    });
  }, 60_000);

  // Live knowledge re-sync -- websites (when the account asked for it)
  // and connected Google Sheets (always, since pointing at a sheet is
  // the request for it to stay current). Hourly: websites are only
  // touched after 24h, and a sheet edited now reaches the bot within
  // the hour, which is the granularity that was actually wanted.
  every(() => {
    websiteKnowledgeOnce().catch((err) => {
      console.error("[ai-knowledge] website sweep failed:", err);
    });
  }, 60 * 60_000);

  // Conversations the customer walked away from. Every five minutes,
  // which is fine granularity against a threshold measured in hours —
  // the setting's own minimum is five minutes, so this can never lag it
  // by more than one tick. A no-op for every account that has not asked
  // for it: the first query filters on the flag.
  every(() => {
    sweepIdleConversations().catch((err) => {
      console.error("[idle-close] sweep interval failed:", err);
    });
  }, 5 * 60_000);

  // A customer answered a team member who has not replied for an hour:
  // the assistant steps in (src/lib/ai/staff-wait-sweep.ts). Every
  // minute, so the wait is an hour, not an hour and a quarter.
  every(() => {
    sweepStaffWaits().catch((err) => {
      console.error("[staff-wait] sweep interval failed:", err);
    });
  }, 60_000);

  // Admin Chat: morning briefs and "chats are piling up" alerts to the
  // admins who switched them on (src/lib/admin-chat/brief-sweep.ts).
  every(() => {
    sweepAdminChatBriefs().catch((err) => {
      console.error("[admin-chat] brief sweep failed:", err);
    });
  }, 5 * 60_000);

  // Reports sent on a schedule to team members, by Admin Chat and email
  // (src/lib/reports/schedule/sweep.ts; claimed once, so two processes
  // never both send).
  every(() => {
    sweepScheduledReports().catch((err) => {
      console.error("[scheduled-reports] sweep failed:", err);
    });
  }, 5 * 60_000);

  // Red alerts from the Performance guide to owners and supervisors on
  // Admin Chat, once per issue per day (src/lib/reports/alerts/sweep.ts).
  every(() => {
    sweepReportAlerts().catch((err) => {
      console.error("[report-alerts] sweep failed:", err);
    });
  }, 30 * 60_000);

  // WhatsApp delivery per number: a sudden fall in delivered messages
  // (webhook broken, blocks, quality) tells the owner and Telegram admins
  // once a day (src/lib/whatsapp/delivery-health.ts). Loaded on demand so
  // nothing in its import graph can stop start-up.
  every(() => {
    import("./src/lib/whatsapp/delivery-health")
      .then((m) => m.sweepDeliveryDrops())
      .catch((err) => console.error("[delivery-health] sweep failed:", err));
  }, 2 * 60 * 60_000);

  // Messenger / Instagram connections: a token that stopped is marked and
  // the owners told once; Instagram Login tokens are renewed before their
  // 60 days end (src/lib/meta/social-health-sweep.ts).
  every(() => {
    sweepSocialConnections().catch((err) => {
      console.error("[social-health] sweep failed:", err);
    });
    // Follower count once per business day per channel, for the growth
    // chart (src/lib/meta/social-insights.ts) — numbers only.
    takeFollowerSnapshots().catch((err) => {
      console.error("[social-insights] snapshot failed:", err);
    });
  }, 6 * 60 * 60_000);

  // AI tagging: tags added (or suggested) by meaning, a minute after the
  // customer's latest message (src/lib/ai/auto-tag.ts).
  every(() => {
    sweepAutoTags().catch((err) => {
      console.error("[auto-tag] sweep failed:", err);
    });
  }, 60_000);

  // "Gmail — full inbox": new mail into the Inbox, read from Gmail's
  // change history every minute (src/lib/google/gmail.ts).
  every(() => {
    gmailOnce().catch((err) => {
      console.error("[gmail] inbox sweep failed:", err);
    });
  }, 60_000);

  // Google Calendar: follow-ups and tasks out to the calendar, and times
  // changed or events cancelled there back in (src/lib/google/calendar.ts).
  every(() => {
    calendarsOnce().catch((err) => {
      console.error("[calendar] sweep failed:", err);
    });
  }, 5 * 60_000);

  // Google Sheets set to "keep in sync": new rows come into their Data
  // Store tables (src/lib/google/sheet-sync.ts). A no-op for an account
  // with no such link — the first query finds none.
  every(() => {
    sheetImportsOnce().catch((err) => {
      console.error("[google-sheet] import sweep failed:", err);
    });
    // Linked Google Forms: new responses into their tables.
    formsOnce().catch((err) => {
      console.error("[google-forms] sweep failed:", err);
    });
    // The hub's health check: tokens still work, permissions still granted.
    sweepGoogleHealth().catch((err) => {
      console.error("[google] health sweep failed:", err);
    });
  }, 15 * 60_000);

  // Two-way Google Sheets: every minute (every 10 once the sheet's Apps
  // Script pings on each change). CRM-side changes don't wait for this —
  // they sync within seconds — it is the safety net and the sheet-side
  // check for sheets without the script (src/lib/google/sheet-two-way.ts).
  every(() => {
    twoWayOnce().catch((err) => {
      console.error("[sheet-sync] sweep failed:", err);
    });
    // Sheet routing: rows changed by any writer, deleted rows, and the
    // retry queue (src/lib/google/sheet-routing.ts). One query when no
    // table has routing rules.
    sweepSheetRouting().catch((err) => {
      console.error("[sheet-routing] sweep failed:", err);
    });
  }, 60_000);

  // Embedding whatever the sweeps above left marked "Not trained".
  //
  // Those sweeps keep the *text* current and always have; nothing kept
  // the embeddings current, so a table somebody edited sat untrained
  // until a human noticed a badge on a settings screen. Ten minutes is
  // well inside the hour the content sweep runs on, and a pass over an
  // unchanged knowledge base costs one query and no provider calls —
  // syncKnowledgeEmbeddings skips every hash it has already seen.
  every(() => {
    trainOnce().catch((err) => {
      console.error("[auto-train] interval failed:", err);
    });
    retryKnowledgeOnce().catch((err) => {
      console.error("[ai-knowledge] retry of failed sources failed:", err);
    });
  }, 10 * 60_000);

  // Connected Microsoft mailboxes: Graph stops reporting new mail after
  // at most seven days unless the subscription is renewed. Hourly, and
  // once shortly after start, renewing anything due within a day.
  const microsoftUpkeep = () => {
    sweepMicrosoftSubscriptions().catch((err) => {
      console.error("[microsoft-mail] upkeep failed:", err);
    });
  };
  if (runJobs) setTimeout(microsoftUpkeep, 60_000);
  every(microsoftUpkeep, 60 * 60_000);

  // PhonePe payment links: PhonePe says plainly that a webhook may never
  // arrive, so open links are asked about on a schedule as well — often
  // while fresh, rarely once old. The status answer, not the webhook, is
  // what marks a payment paid (see src/lib/payments/phonepe-reconcile.ts).
  every(() => {
    sweepPhonePePayments().catch((err) => {
      console.error("[phonepe] sweep failed:", err);
    });
  }, 2 * 60_000);

  // Chat offers nobody answered — the rotation moves on, and when it runs
  // out the customer is told and a callback is scheduled. Agents online
  // trigger this themselves; this is for the night, when nobody is.
  // (/api/offers/cron was meant to, but sat behind the login check.)
  every(() => {
    staleOffersOnce().catch((err) => {
      console.error("[offers] sweep failed:", err);
    });
  }, 60_000);

  // Website chat visitors whose session ran out (30 days unused). Their
  // conversations and contacts stay; only the dead credential goes.
  every(() => {
    sweepExpiredWebChatSessions().catch((err) => {
      console.error("[webchat] session sweep failed:", err);
    });
  }, 60 * 60_000);

  // Every Data Store query names the columns migration 113 adds, and
  // every message and scheduled-message query the ones 112 adds (the
  // scheduled-message sweep above fails each minute without them). Make
  // sure they exist on a server whose database has not had the
  // migrations run — nullable additions, applied once.
  ensureDataStoreColumns().catch((err) => {
    console.error("[data-store] could not add the tracking columns:", err);
  });
  ensureEmailColumns().catch((err) => {
    console.error("[email] could not add the email columns:", err);
  });
  // Where each AI reply came from (migration 114).
  ensureAiMetaColumn().catch((err) => {
    console.error("[ai-sources] could not add messages.ai_meta:", err);
  });
});

/** Emit a real-time event to all sockets in an account's room. */
export function emitToAccount(
  accountId: string,
  event: string,
  data: unknown
) {
  const io = (global as unknown as { io?: SocketIOServer }).io;
  if (io) {
    io.to(`account:${accountId}`).emit(event, data);
  }
}
