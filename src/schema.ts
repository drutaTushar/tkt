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
  comments: Comment[];
}

export interface Comment {
  author: string;
  body: string;
  created_at: string;
}

export type TicketInput = Omit<Ticket, "id" | "created_at" | "updated_at" | "comments" | "status">;
