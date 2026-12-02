import { logger } from "../logger.ts";
import { fail } from "../runtime.ts";
import { createAdminTelegramNotifier } from "../integrations/telegram.ts";
import { buildProcessFailureAlert, retrieveProcessFailureContext } from "./failure-context.ts";

try {
  logger.warn("Linkus Dinkus failed. Sending its process-failure notification.");
  const context = retrieveProcessFailureContext();
  const notifier = createAdminTelegramNotifier();
  await notifier.sendProcessFailure(buildProcessFailureAlert(context));
  logger.info("process-failure notification was sent.");
} catch (error: unknown) {
  fail(error);
}
