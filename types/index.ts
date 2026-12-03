export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export const BOOKING_STATUSES = [
  "solicitado",
  "confirmado",
  "aguardando_informacoes",
  "cancelado",
  "realizado",
  "nao_compareceu",
] as const;

export type BookingStatus = (typeof BOOKING_STATUSES)[number];

export const ASSESSMENT_MODALITIES = ["presencial", "online"] as const;

export type AssessmentModality = (typeof ASSESSMENT_MODALITIES)[number];

export const ASSESSMENT_MODALITY_LABELS: Record<AssessmentModality, string> = {
  online: "Avaliação Online",
  presencial: "Avaliação Presencial",
};

export const CANDIDATE_STATUSES = [
  "confirmado",
  "realizado",
  "nao_compareceu",
  "cancelado",
] as const;

export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

export const CANDIDATE_STATUS_LABELS: Record<CandidateStatus, string> = {
  cancelado: "Cancelado",
  confirmado: "Confirmado",
  nao_compareceu: "Não compareceu",
  realizado: "Realizado",
};

export const SERVICE_COMPANIES = ["lince", "psicoespaco"] as const;

export type ServiceCompany = (typeof SERVICE_COMPANIES)[number];

export const BOOKING_STATUS_LABELS: Record<BookingStatus, string> = {
  solicitado: "Confirmado",
  confirmado: "Confirmado",
  aguardando_informacoes: "Aguardando informações",
  cancelado: "Cancelado",
  realizado: "Realizado",
  nao_compareceu: "Não compareceu",
};

export type TestRoomSession = {
  id: string;
  session_date: string;
  start_time: string;
  capacity: number;
  status: string;
  created_at: string;
};

export type TestRoomSessionWithAvailability = {
  id: string;
  session_date: string;
  start_time: string;
  capacity: number;
  status: string;
  occupied_spots: number;
  available_spots: number;
};

export type ScheduleAdminSession = TestRoomSessionWithAvailability & {
  created_at: string;
  linked_bookings: number;
  linked_candidates: number;
};

export type ScheduleWeeklyPresetRule = {
  weekday: number;
  time: string;
  capacity: number;
  status: "aberta" | "fechada";
};

export type ScheduleWeeklyPresetPreview = {
  today: string;
  through: string;
  revision: number;
  enabled: boolean;
  toCreate: { date: string; time: string; capacity: number; status: string }[];
  existing: { date: string; time: string; status: string }[];
};

export type ScheduleMovePreview = {
  source_session_id: string;
  old_date: string;
  old_time: string;
  new_date: string;
  new_time: string;
  capacity: number;
  status: string;
  affected_bookings: number;
  eligible_candidates: number;
  affected_manual_bookings: number;
  preserved_candidates: number;
  destination_occupied: number;
  destination_available: number;
  email_count: number;
  conflicts: string[];
  warnings: string[];
  can_confirm: boolean;
  fingerprint: string;
};

export type ScheduleChangeEvent = {
  id: string;
  request_id: string;
  operator_user_id: string;
  operation: "create" | "move" | "capacity" | "open" | "close";
  source_session_id: string | null;
  destination_session_id: string | null;
  old_date: string | null;
  old_time: string | null;
  new_date: string | null;
  new_time: string | null;
  old_capacity: number | null;
  new_capacity: number | null;
  old_status: string | null;
  new_status: string | null;
  affected_candidates: number;
  affected_bookings: number;
  moved_candidates?: number;
  preserved_candidates?: number;
  affected_manual_bookings?: number;
  preview_fingerprint?: string | null;
  reason: string;
  created_at: string;
};

export type Booking = {
  id: string;
  booking_type: BookingType | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  demand: BookingDemand | null;
  requester_email: string | null;
  archived_at: string | null;
  session_id: string | null;
  assessment_modality: AssessmentModality;
  company_name: string;
  contact_name: string;
  contact_email: string;
  contact_phone: string | null;
  candidates_count: number;
  notes: string | null;
  service_company: string;
  status: BookingStatus;
  public_token: string;
  created_at: string;
};

export type BookingCandidate = {
  id: string;
  archived_at: string | null;
  booking_id: string;
  candidate_session_id: string | null;
  candidate_name: string;
  desired_role: string;
  candidate_phone: string | null;
  candidate_email: string | null;
  candidate_status: CandidateStatus;
  admin_notes: string | null;
  cancelled_at: string | null;
  no_show_notified_at: string | null;
  rescheduled_at: string | null;
  resume_url: string | null;
  created_at: string;
};

export type StatusHistory = {
  id: string;
  booking_id: string;
  old_status: BookingStatus | null;
  new_status: BookingStatus;
  changed_by: string | null;
  note: string | null;
  created_at: string;
};

export type ScheduleNotificationOutboxRow = {
  id: string;
  event_id: string;
  booking_id: string;
  recipient_email: string;
  company_name: string;
  email_subject: string;
  email_body: string;
  old_date: string;
  old_time: string;
  new_date: string;
  new_time: string;
  lease_token: string | null;
};

export type ScheduleInternalAlertRow = {
  id: string;
  event_id: string;
  read_at: string | null;
  read_by: string | null;
  created_at: string;
};

export type ScheduleInternalAlertOverviewRow = ScheduleInternalAlertRow & {
  operator_user_id: string;
  source_session_id: string | null;
  destination_session_id: string | null;
  old_date: string | null;
  old_time: string | null;
  new_date: string | null;
  new_time: string | null;
  affected_candidates: number;
  affected_bookings: number;
  notification_state: string;
};

export type BookingWithSession = Booking & {
  booking_candidates?: BookingCandidate[];
  test_room_sessions: Pick<
    TestRoomSession,
    "session_date" | "start_time"
  > | null;
};

type TableDefinition<Row, Insert, Update> = {
  Row: Row;
  Insert: Insert;
  Update: Update;
  Relationships: [];
};

export type Database = {
  public: {
    Tables: {
      schedule_weekly_preset_state: TableDefinition<
        { id: boolean; enabled: boolean; horizon_weeks: number; revision: number;
          updated_at: string; updated_by: string | null }, never, never
      >;
      schedule_weekly_preset_slots: TableDefinition<
        { weekday: number; start_time: string; capacity: number; status: "aberta" | "fechada" },
        never, never
      >;
      schedule_weekly_preset_exceptions: TableDefinition<
        { excluded_date: string; reason: string }, never, never
      >;
      schedule_change_events: TableDefinition<ScheduleChangeEvent, never, never>;
      schedule_internal_alerts: TableDefinition<
        ScheduleInternalAlertRow,
        { event_id: string; id?: string; created_at?: string; read_at?: string | null; read_by?: string | null },
        Pick<ScheduleInternalAlertRow, "read_at" | "read_by">
      >;
      test_room_sessions: TableDefinition<
        TestRoomSession,
        {
          id?: string;
          session_date: string;
          start_time: string;
          capacity?: number;
          status?: string;
          created_at?: string;
        },
        Partial<TestRoomSession>
      >;
      bookings: TableDefinition<
        Booking,
        {
          id?: string;
          session_id?: string | null;
          booking_type?: BookingType | null;
          scheduled_date?: string | null;
          scheduled_time?: string | null;
          demand?: BookingDemand | null;
          requester_email?: string | null;
          archived_at?: string | null;
          assessment_modality?: AssessmentModality;
          company_name: string;
          contact_name: string;
          contact_email: string;
          contact_phone?: string | null;
          candidates_count: number;
          notes?: string | null;
          status?: BookingStatus;
          public_token: string;
          service_company?: string;
          created_at?: string;
        },
        Partial<Booking>
      >;
      booking_candidates: TableDefinition<
        BookingCandidate,
        {
          id?: string;
          booking_id: string;
          archived_at?: string | null;
          candidate_session_id?: string | null;
          candidate_name: string;
          desired_role: string;
          candidate_phone?: string | null;
          candidate_email?: string | null;
          candidate_status?: CandidateStatus;
          admin_notes?: string | null;
          cancelled_at?: string | null;
          no_show_notified_at?: string | null;
          rescheduled_at?: string | null;
          resume_url?: string | null;
          created_at?: string;
        },
        Partial<BookingCandidate>
      >;
      status_history: TableDefinition<
        StatusHistory,
        {
          id?: string;
          booking_id: string;
          old_status?: BookingStatus | null;
          new_status: BookingStatus;
          changed_by?: string | null;
          note?: string | null;
          created_at?: string;
        },
        Partial<StatusHistory>
      >;
    };
    Views: {
      schedule_admin_session_overview: {
        Row: ScheduleAdminSession;
        Relationships: [];
      };
      schedule_internal_alert_overview: {
        Row: ScheduleInternalAlertOverviewRow;
        Relationships: [];
      };
      test_room_sessions_with_availability: {
        Row: TestRoomSessionWithAvailability;
        Relationships: [];
      };
    };
    Functions: {
      admin_preview_schedule_weekly_preset: {
        Args: Record<PropertyKey, never>;
        Returns: ScheduleWeeklyPresetPreview;
      };
      admin_save_schedule_weekly_preset: {
        Args: { p_operator_user_id: string; p_expected_revision: number;
          p_horizon_weeks: number; p_rules: Json };
        Returns: number;
      };
      admin_generate_schedule_weekly_preset: {
        Args: { p_operator_user_id: string; p_expected_revision: number;
          p_expected_today: string; p_activate: boolean };
        Returns: { created: number; existing: number; enabled: boolean };
      };
      admin_set_booking_status: {
        Args: { p_booking_id: string; p_new_status: BookingStatus;
          p_note: string; p_operator_user_id: string };
        Returns: { old_status: BookingStatus; new_status: BookingStatus }[];
      };
        admin_preview_schedule_move: {
          Args: { p_session_id: string; p_new_date: string; p_new_time: string;
            p_new_capacity: number; p_new_status: string };
          Returns: ScheduleMovePreview;
        };
        admin_move_schedule_session: {
          Args: { p_request_id: string; p_operator_user_id: string; p_session_id: string;
            p_new_date: string; p_new_time: string; p_new_capacity: number;
            p_new_status: string; p_reason: string; p_preview_fingerprint: string };
          Returns: string;
        };
      admin_create_schedule_session: {
        Args: { p_request_id: string; p_operator_user_id: string; p_date: string;
          p_time: string; p_capacity: number; p_status: string; p_reason: string };
        Returns: string;
      };
      admin_update_schedule_session: {
        Args: { p_request_id: string; p_operator_user_id: string; p_session_id: string;
          p_expected_date: string; p_expected_time: string; p_expected_capacity: number;
          p_expected_status: string; p_expected_occupied: number;
          p_expected_linked_bookings: number; p_expected_linked_candidates: number;
          p_new_date: string; p_new_time: string; p_new_capacity: number;
          p_new_status: string; p_reason: string };
        Returns: string;
      };
      reschedule_public_candidate: {
        Args: {
          p_token: string;
          p_candidate_id: string;
          p_new_session_id: string;
        };
        Returns: boolean;
      };
      claim_schedule_notifications: {
        Args: { p_limit: number };
        Returns: ScheduleNotificationOutboxRow[];
      };
      finish_schedule_notification: {
        Args: {
          p_id: string;
          p_lease_token: string;
          p_provider_message_id: string | null;
          p_error: string | null;
        };
        Returns: boolean;
      };
      create_manual_booking: {
        Args: { p_booking: Json; p_candidate: Json };
        Returns: string;
      };
      create_principal_booking: {
        Args: { p_booking: Json; p_candidates: Json };
        Returns: string;
      };
      admin_week_report: {
        Args: { p_start: string; p_end: string };
        Returns: Json;
      };
      archive_exported_candidates: {
        Args: { p_start: string; p_end: string; p_candidates: Json };
        Returns: number;
      };
    };
    Enums: Record<string, never>;
    CompositeTypes: Record<string, never>;
  };
};

export type BookingType = "principal" | "avulso";
export const BOOKING_DEMAND_LABELS = {
  recrutamento_selecao: "Recrutamento e Seleção",
  avaliacao_psicologica: "Avaliação Psicológica",
} as const;
export type BookingDemand = keyof typeof BOOKING_DEMAND_LABELS;
