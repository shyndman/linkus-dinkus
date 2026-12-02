import { logger } from "../logger.ts";
import { fail } from "../runtime.ts";
import { createAdminTelegramNotifier } from "../integrations/telegram.ts";

import { buildFailureNotificationText, retrieveProcessFailureContext, splitFailureNotification } from "./failure-context.ts";

try {
  logger.warn("Linkus Dinkus failed. Sending its process-failure notification.");
  const context = retrieveProcessFailureContext();
  const notify = createAdminTelegramNotifier();
  for (const message of splitFailureNotification(buildFailureNotificationText(context))) {
    await notify(message);
  }
  logger.info("process-failure notification was sent.");
} catch (error: unknown) {
  fail(error);
}
