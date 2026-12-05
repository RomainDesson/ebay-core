/** What `http/` needs from a logger; a pino logger fits, without `http/` importing pino. */
export type HttpLogger = {
  info(obj: object, msg: string): void;
  error(obj: object, msg: string): void;
};
