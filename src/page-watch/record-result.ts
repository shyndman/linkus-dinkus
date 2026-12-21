import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  createAdminTelegramNotifier,
  type AdminTelegramNotifier,
} from "../integrations/telegram.ts";
import { errorDetail, logger } from "../logger.ts";
import { fail, getUrlSnapshotDirectory } from "../runtime.ts";
import {
  buildPageIncidentAlert,
  retrieveProcessFailureContext,
  type ProcessFailureContext,
} from "./failure-context.ts";
import { readOrganizationName } from "./organization-name.ts";

export type UrlResult = "success" | "failure";

const FailureStateSchema = z.object({
  consecutiveFailures: z.number().int().nonnegative(),
  alertSent: z.boolean().default(false),
  lastFailureReason: z.string().nullable().default(null),
});

type FailureState = Readonly<z.infer<typeof FailureStateSchema>>;

export type RecordResult = Readonly<{
  url: string;
  result: UrlResult;
  consecutiveFailures: number;
  notified: boolean;
  incidentActive: boolean;
}>;

export type PageHealthNotifier = Pick<
  AdminTelegramNotifier,
  "sendPageIncident" | "sendPageRecovery"
>;

const STATE_FILENAME = "failure-state.json";
const FAILURE_ALERT_THRESHOLD = 6;
type ProcessContextRetriever = () => ProcessFailureContext;

async function readFailureState(path: string): Promise<FailureState> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, "utf8"));
    const state = FailureStateSchema.parse(raw);
    logger.debug("read the failure streak.", {
      consecutiveFailures: state.consecutiveFailures,
      alertSent: state.alertSent,
    });
    return state;
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      logger.debug("no failure state exists yet. The failure streak starts at zero.");
      return { consecutiveFailures: 0, alertSent: false, lastFailureReason: null };
    }
    logger.error("could not read the failure state.", { path, error: errorDetail(error) });
    throw error;
  }
}

async function writeFailureState(path: string, state: FailureState): Promise<void> {
  try {
    await writeFile(path, `${JSON.stringify(state)}\n`, "utf8");
  } catch (error: unknown) {
    logger.error("could not save the failure state.", { path, error: errorDetail(error) });
    throw error;
  }
}

async function sendIncidentAlert(
  notifier: PageHealthNotifier | null,
  organizationName: string | null,
  url: string,
  consecutiveFailures: number,
  detail: string | null,
  retrieveProcessContext: ProcessContextRetriever,
): Promise<boolean> {
  try {
    const admin = notifier ?? createAdminTelegramNotifier();
    const context = retrieveProcessContext();
    await admin.sendPageIncident(
      buildPageIncidentAlert(organizationName, url, consecutiveFailures, detail, context),
    );
    logger.info("sent the page incident alert.", { url, organizationName, consecutiveFailures });
    return true;
  } catch (error: unknown) {
    logger.error(
      "could not send the page watch failure alert. It will be retried on the next failure.",
      {
        url,
        error: errorDetail(error),
      },
    );
    throw error;
  }
}

async function sendRecoveryAlert(
  notifier: PageHealthNotifier | null,
  organizationName: string | null,
  url: string,
  previousConsecutiveFailures: number,
): Promise<boolean> {
  try {
    const admin = notifier ?? createAdminTelegramNotifier();
    await admin.sendPageRecovery({ organizationName, url, previousConsecutiveFailures });
    logger.info("sent the page recovery notice.", {
      url,
      organizationName,
      previousConsecutiveFailures,
    });
    return true;
  } catch (error: unknown) {
    logger.error("could not send the page recovery notice.", { url, error: errorDetail(error) });
    throw error;
  }
}

async function notifyHealthTransition(
  result: UrlResult,
  previous: FailureState,
  consecutiveFailures: number,
  url: string,
  detail: string | null,
  snapshotDirectory: string,
  notifier: PageHealthNotifier | null,
  retrieveProcessContext: ProcessContextRetriever,
): Promise<boolean> {
  if (
    result === "failure" &&
    consecutiveFailures >= FAILURE_ALERT_THRESHOLD &&
    !previous.alertSent
  ) {
    const organizationName = await readOrganizationName(snapshotDirectory);
    return sendIncidentAlert(
      notifier,
      organizationName,
      url,
      consecutiveFailures,
      detail,
      retrieveProcessContext,
    );
  }

  if (result === "success" && previous.alertSent) {
    const organizationName = await readOrganizationName(snapshotDirectory);
    return sendRecoveryAlert(notifier, organizationName, url, previous.consecutiveFailures);
  }

  return false;
}

export async function recordUrlResult(
  url: string,
  result: UrlResult,
  detail: string | null = null,
  notifier: PageHealthNotifier | null = null,
  resolveSnapshotDirectory: (url: string) => Promise<string> = getUrlSnapshotDirectory,
  retrieveProcessContext: ProcessContextRetriever = retrieveProcessFailureContext,
): Promise<RecordResult> {
  logger.debug("recording the result of one watched page.");
  const snapshotDirectory = await resolveSnapshotDirectory(url);
  const statePath = join(snapshotDirectory, STATE_FILENAME);
  const previous = await readFailureState(statePath);
  const consecutiveFailures = result === "success" ? 0 : previous.consecutiveFailures + 1;

  logger.debug(result === "success" ? "page succeeded." : "page failed.", {
    previousConsecutiveFailures: previous.consecutiveFailures,
    consecutiveFailures,
  });

  let notified = false;
  let alertSent = result === "success" ? false : previous.alertSent;
  const lastFailureReason = result === "failure" ? detail : null;

  try {
    notified = await notifyHealthTransition(
      result,
      previous,
      consecutiveFailures,
      url,
      detail,
      snapshotDirectory,
      notifier,
      retrieveProcessContext,
    );
    if (result === "failure" && notified) {
      alertSent = true;
    }
  } finally {
    await mkdir(snapshotDirectory, { recursive: true });
    await writeFailureState(statePath, { consecutiveFailures, alertSent, lastFailureReason });
    if (result === "failure") {
      logger.warn("saved the unresolved page incident.", { url, consecutiveFailures, alertSent });
    } else if (previous.consecutiveFailures > 0) {
      logger.info("the page recovered.", {
        url,
        previousConsecutiveFailures: previous.consecutiveFailures,
      });
    }
  }

  return {
    url,
    result,
    consecutiveFailures,
    notified,
    incidentActive: consecutiveFailures >= FAILURE_ALERT_THRESHOLD,
  };
}

async function main(): Promise<void> {
  const url = process.argv[2];
  const result = process.argv[3];
  if (!url || (result !== "success" && result !== "failure")) {
    throw new Error("Usage: bin/record-url-result <url> <success|failure>");
  }
  process.stdout.write(`${JSON.stringify(await recordUrlResult(url, result))}\n`);
}

const entryPath = process.argv[1];
if (entryPath !== undefined && import.meta.url === pathToFileURL(entryPath).href) {
  main().catch(fail);
}
