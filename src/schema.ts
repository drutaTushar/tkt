export interface Ticket {
  id: string;
  title: string;
  type: string;
  status: string;
  severity: string;
  priority: string;
  component: string;
  labels: string[];
  reporter: string;
  assignee: string;
  reproducible: boolean;
  repro_rate: number;
  environment: string;
  affected_version: string;
  date_observed: string;
  screenshot: string;
  logfile: string;
  description: string;
  created_at: string;
  updated_at: string;
  /** Incremented by every tkt write. 0 = file never written by a rev-aware tkt. */
  rev: number;
  /** Frontmatter keys tkt does not know about — preserved verbatim, in order. */
  extra: Record<string, unknown>;
  comments: Comment[];
  /** Parse-time diagnostics (not serialized). */
  warnings?: string[];
}

export interface Comment {
  author: string;
  body: string;
  created_at: string;
}
