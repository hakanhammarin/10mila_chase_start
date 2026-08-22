export interface Logger {
  debug(message: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

function timestamp(): string {
  return new Date().toISOString();
}

export function logger(scope: string): Logger {
  const prefix = `[${scope}]`;
  return {
    debug: (message) => {
      if (process.env.CHASE_START_DEBUG) {
        console.log(`${timestamp()} DEBUG ${prefix} ${message}`);
      }
    },
    info: (message) =>
      console.log(`${timestamp()} INFO  ${prefix} ${message}`),
    warn: (message) =>
      console.warn(`${timestamp()} WARN  ${prefix} ${message}`),
    error: (message) =>
      console.error(`${timestamp()} ERROR ${prefix} ${message}`),
  };
}
