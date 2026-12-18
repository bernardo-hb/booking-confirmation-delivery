export const APP_CONFIG = Symbol('APP_CONFIG');

export type LogWriter = (line: string) => void;

export const LOG_WRITER = Symbol('LOG_WRITER');
