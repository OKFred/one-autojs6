/**
 * Try an acknowledged MQTT delivery before starting an authenticated HTTP fallback.
 * @param options Available senders for the same immutable message.
 * @returns False if neither channel is available; rejects if delivery fails.
 */
export async function deliverMqttFirst(options: {
  mqtt?: () => Promise<void>;
  http?: () => Promise<void>;
}): Promise<boolean> {
  if (options.mqtt) {
    try {
      await options.mqtt();
      return true;
    } catch (error) {
      if (!options.http) throw error;
    }
  }
  if (!options.http) return false;
  await options.http();
  return true;
}
