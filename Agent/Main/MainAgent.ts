export interface MainAgent {
  version: string;
  run(): Promise<Record<string, string>>;
  abort(reason?: string): Promise<void>;
}
