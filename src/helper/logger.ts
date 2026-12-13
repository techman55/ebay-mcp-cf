/**
 * Console logger for Workers (visible in `wrangler tail` and Workers Logs).
 * Same interface as the old file logger; file logging is not available on Workers.
 * DEBUG output is off unless setDebug(true) is called (EBAY_MCP_DEBUG="true").
 */
class Logger {
  private debugEnabled = false;

  setDebug(enabled: boolean): void {
    this.debugEnabled = enabled;
  }

  private format(message: string, data?: unknown): string {
    if (data === undefined || data === null) {return message;}
    return `${message} ${typeof data === "string" ? data : safeStringify(data)}`;
  }

  info(message: string, data?: unknown): void {
    console.log(`[INFO] ${this.format(message, data)}`);
  }

  warn(message: string, data?: unknown): void {
    console.warn(`[WARN] ${this.format(message, data)}`);
  }

  error(message: string, error?: Error | unknown): void {
    let errorMessage = message;
    if (error instanceof Error) {
      errorMessage += ` - ${error.message}`;
    } else if (error !== undefined && error !== null) {
      errorMessage += ` - ${String(error)}`;
    }
    console.error(`[ERROR] ${errorMessage}`);
  }

  debug(message: string, data?: unknown): void {
    if (!this.debugEnabled) {return;}
    console.log(`[DEBUG] ${this.format(message, data)}`);
  }
}

function safeStringify(data: unknown): string {
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

// Export a singleton instance
export const logger = new Logger();
