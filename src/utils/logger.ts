export const logger = {
  info(event: string, data?: Record<string, unknown>): void {
    if (process.env.NODE_ENV === 'test') return;
    console.log(JSON.stringify({ level: 'info', event, ts: new Date().toISOString(), ...data }));
  },
  warn(event: string, data?: Record<string, unknown>): void {
    if (process.env.NODE_ENV === 'test') return;
    console.warn(JSON.stringify({ level: 'warn', event, ts: new Date().toISOString(), ...data }));
  },
  error(event: string, data?: Record<string, unknown>): void {
    console.error(JSON.stringify({ level: 'error', event, ts: new Date().toISOString(), ...data }));
  },
};
