import { createClient, SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

// ============================================================
// NEXUS - COMPANY CONNECTIONS
// Power BI + SAP + módulos + logística + segurança
// Versão integrada com reclamações de clientes e sugestões
// automáticas de códigos de peças, ferramentas e equipamentos.
// ============================================================

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const OWNER_ACTIONS = new Set(["list", "save", "test", "delete"]);

const OWNER_INTEGRATION_ACTIONS = new Set([
  "integration_entitlements_list",
  "integration_entitlement_set",
]);

const TENANT_ACTIONS = new Set([
  "entries_list",
  "entries_get",
  "entries_insert",
  "entries_update",
  "entries_delete",
  "module_entitlements",
  "module_list",
  "module_save",
  "module_delete",
  "module_suggestions",
  "integrations_list",
  "integration_config_get",
  "integration_config_save",
  "integration_config_test",
  "integration_config_push",
  "integration_config_sync",
  "logistics_movement",
]);

const WRITE_ACTIONS = new Set([
  "entries_insert",
  "entries_update",
  "entries_delete",
  "module_save",
  "module_delete",
  "logistics_movement",
  "integration_config_save",
]);

// Campos obrigatórios por recurso (espelham o esquema das tabelas da empresa).
const REQUIRED_FIELDS: Record<string, string[]> = {
  production: ["order_code", "product_code", "product_name"],
  production_records: ["production_date", "product_code", "quantity"],
  // Removidos ncr_code e inspection_code (podem ser gerados por trigger no banco)
  quality: ["title", "description"],
  quality_inspections: ["inspection_type"],
  quality_actions: ["nonconformity_id", "action_type", "description"],
  engineering: ["project_code", "title"],
  engineering_changes: ["change_code", "title", "change_type", "reason"],
  engineering_documents: ["document_code", "title"],
  tooling: ["asset_code", "name"],
  // Removidos note_code e plan_code (gerados por trigger no banco)
  tooling_notes: ["note_type", "title"],
  tooling_plans: ["asset_id", "title", "next_due_date"],
  tooling_calendar: ["plan_id", "asset_id", "due_date"],
  logistics: ["item_code", "description"],
  logistics_movements: ["item_id", "movement_type", "quantity"],
  maintenance: ["asset_code", "name"],
  maintenance_orders: ["asset_id", "order_number", "order_type", "title"],
  maintenance_plans: ["asset_id", "title", "frequency_value", "frequency_unit"],
  training: ["course_code", "title"],
  training_records: ["course_id", "employee_name"],
};

const SCI_FIELD_LABELS: Record<string, string> = {
  order_code: "Código da ordem", product_code: "Produto", product_name: "Nome do produto",
  production_date: "Data da produção", quantity: "Quantidade",
  ncr_code: "Código da NC", title: "Título", description: "Descrição",
  inspection_code: "Código da inspeção", inspection_type: "Tipo de inspeção",
  nonconformity_id: "Não conformidade", action_type: "Tipo de ação",
  project_code: "Código do projeto", change_code: "Código da alteração",
  change_type: "Tipo de alteração", reason: "Motivo",
  document_code: "Código do documento", asset_code: "Código do ativo", name: "Nome",
  note_code: "Código da nota", note_type: "Tipo de nota", asset_id: "Ativo",
  plan_code: "Código do plano", plan_id: "Plano", due_date: "Vencimento",
  delivery: "Entrega",
  item_code: "Código do material", item_id: "Material",
  movement_type: "Tipo de movimentação",
  order_number: "Número da ordem", order_type: "Tipo de ordem",
  frequency_value: "Intervalo", frequency_unit: "Unidade do intervalo",
  course_code: "Código do curso", course_id: "Curso", employee_name: "Funcionário",
};

const ENTRY_FIELDS = [
  "activity", "piece_code", "quantity", "shift", "production_date",
  "operator_registration", "has_complaint", "complaint_description", "nonconformities",
];

const INTEGRATION_PROVIDERS = ["powerbi", "sap"] as const;
type IntegrationProvider = typeof INTEGRATION_PROVIDERS[number];

const POWERBI_ALLOWED_TABLES = [
  "production_entries",
  "production_orders",
  "production_records",
  "quality_nonconformities",
  "quality_inspections",
  "logistics_items",
  "logistics_movements",
  "maintenance_orders",
  "tooling_assets",
  "training_records",
] as const;

const PAGE_SIZE = 1000;
const MAX_ROWS = 50000;
const REQUEST_TIMEOUT = 30000;

// ============================================================
// AMBIENTE
// ============================================================

function requiredEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`Configure o secret ${name} na Edge Function.`);
  return value;
}

function normalizeProjectUrl(value: unknown): string {
  const raw = String(value ?? "").trim().replace(/\/+$/, "");
  let parsed: URL;

  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("URL do projeto Supabase inválida.");
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname.endsWith(".supabase.co")
  ) {
    throw new Error("Informe uma URL base HTTPS válida do Supabase.");
  }

  return raw;
}

function safeText(value: unknown, max = 500): string {
  return String(value ?? "").trim().slice(0, max);
}

function validProvider(value: unknown): value is IntegrationProvider {
  return INTEGRATION_PROVIDERS.includes(value as IntegrationProvider);
}

function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// ============================================================
// CRIPTOGRAFIA
// ============================================================

function decodeBase64(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized);
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function encodeBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function encryptionKey(): Promise<CryptoKey> {
  const secret = requiredEnv("NEXUS_CONNECTIONS_ENCRYPTION_KEY");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );

  return await crypto.subtle.importKey(
    "raw",
    digest,
    { name: "AES-GCM" },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptSecret(plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));

  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    await encryptionKey(),
    new TextEncoder().encode(plain),
  );

  return `${encodeBase64(iv)}.${encodeBase64(new Uint8Array(encrypted))}`;
}

async function decryptSecret(value: string): Promise<string> {
  const [ivPart, cipherPart] = value.split(".");

  if (!ivPart || !cipherPart) {
    throw new Error("Credencial criptografada inválida. Salve novamente.");
  }

  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: decodeBase64(ivPart) },
    await encryptionKey(),
    decodeBase64(cipherPart),
  );

  return new TextDecoder().decode(decrypted);
}

// ============================================================
// FETCH COM TIMEOUT
// ============================================================

async function resilientFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const method = String(init.method || "GET").toUpperCase();
  const isRead = method === "GET" || method === "HEAD";
  const attempts = isRead ? 3 : 1;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(input, {
        ...init,
        signal: init.signal || AbortSignal.timeout(REQUEST_TIMEOUT),
      });

      if (
        isRead &&
        attempt < attempts &&
        [502, 503, 504].includes(response.status)
      ) {
        await response.body?.cancel();
        await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
        continue;
      }

      return response;
    } catch (error) {
      lastError = error;
      if (!isRead || attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300 * attempt));
    }
  }

  throw lastError || new Error("Falha de comunicação.");
}

async function logFailure(
  admin: SupabaseClient | null,
  data: {
    company_id: string | null;
    action: string;
    message: string;
    user_id?: string | null;
    details?: string;
  },
) {
  if (!admin) return;
  try {
    const { error } = await admin.from("nexus_error_log").insert({
      company_id: data.company_id && UUID_RE.test(data.company_id) ? data.company_id : null,
      user_id: data.user_id || null,
      action: data.action.slice(0, 100),
      message: data.message.slice(0, 2000),
      details: (data.details || "").slice(0, 4000) || null,
    });
    if (error) console.error("Falha ao registrar erro:", error.message);
  } catch (e) {
    console.error("Falha ao registrar erro:", e);
  }
}

function createTenantClient(url: string, secret: string): SupabaseClient {
  return createClient(url, secret, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: { fetch: resilientFetch },
  });
}

// ============================================================
// SEGURANÇA DE ENDPOINT SAP
// ============================================================

function validateSapUrl(value: unknown): string {
  const raw = safeText(value, 1000);
  let url: URL;

  try {
    url = new URL(raw);
  } catch {
    throw new Error("Informe uma URL válida para o serviço SAP.");
  }

  const host = url.hostname.toLowerCase();

  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "127.0.0.1" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host) ||
    !host.includes(".")
  ) {
    throw new Error(
      "O SAP precisa utilizar um endpoint HTTPS público. Para SAP On-Premise, utilize um gateway seguro.",
    );
  }

  return url.toString().replace(/\/+$/, "");
}

async function integrationFetch(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error(
      "O endpoint redirecionou a conexão. Redirecionamentos não são permitidos.",
    );
  }

  return response;
}

// ============================================================
// MÓDULOS
// ============================================================

type ModuleSpec = {
  table: string;
  fields: string[];
  searchField?: string;
  orderColumn: string;
};

const MODULE_TABLES: Record<string, ModuleSpec> = {
  production: {
    table: "nexus_production_orders",
    fields: [
      "order_code", "product_code", "product_name",
      "planned_quantity", "produced_quantity", "rejected_quantity",
      "line_name", "shift_name", "status", "planned_start",
      "planned_end", "started_at", "completed_at",
      "responsible_id", "notes",
    ],
    searchField: "product_name",
    orderColumn: "created_at",
  },

  production_records: {
    table: "nexus_production_records",
    fields: [
      "order_id", "production_date", "shift_name", "line_name",
      "product_code", "quantity", "rejected_quantity",
      "operator_id", "downtime_minutes", "notes",
    ],
    searchField: "product_code",
    orderColumn: "created_at",
  },

  quality: {
    table: "nexus_quality_nonconformities",
    fields: [
      "ncr_code",
      "title",
      "description",
      "source",
      "severity",
      "status",
      "product_code",
      "lot_code",
      "area",
      "detected_at",
      "responsible_id",
      "root_cause",
      "containment_action",
      "corrective_action",
      "preventive_action",
      "due_date",
      "closed_at",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  quality_inspections: {
    table: "nexus_quality_inspections",
    fields: [
      "inspection_code", "inspection_type", "reference_code",
      "product_code", "lot_code", "inspected_quantity",
      "approved_quantity", "rejected_quantity", "result",
      "inspector_id", "inspected_at", "notes",
    ],
    searchField: "inspection_code",
    orderColumn: "created_at",
  },

  quality_actions: {
    table: "nexus_quality_action_items",
    fields: [
      "nonconformity_id", "action_type", "description",
      "responsible_id", "due_date", "status", "completed_at",
      "evidence_url",
    ],
    searchField: "description",
    orderColumn: "created_at",
  },

  engineering: {
    table: "nexus_engineering_projects",
    fields: [
      "project_code", "title", "description", "project_type",
      "status", "owner_id", "start_date", "target_date",
      "completed_at", "priority",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  engineering_changes: {
    table: "nexus_engineering_changes",
    fields: [
      "change_code", "title", "change_type", "reason",
      "impact_analysis", "risk_analysis", "status",
      "requested_by", "approved_by", "implementation_date",
      "project_id",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  engineering_documents: {
    table: "nexus_engineering_documents",
    fields: [
      "document_code", "title", "revision", "document_type",
      "storage_path", "status", "owner_id", "approved_by",
      "approved_at",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  tooling: {
    table: "nexus_tooling_assets",
    fields: [
      "asset_code", "name", "description", "tool_type",
      "serial_number", "location", "line_name", "status",
      "acquisition_date", "last_preventive_at",
      "next_preventive_at", "responsible_id",
    ],
    searchField: "name",
    orderColumn: "created_at",
  },

  tooling_notes: {
    table: "nexus_tooling_notes",
    fields: [
      "note_code", "asset_id", "note_type", "title",
      "problem_description", "service_description", "priority",
      "status", "opened_by", "responsible_id", "opened_at",
      "due_date", "completed_at", "downtime_minutes", "cost",
      "attachments",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  tooling_plans: {
    table: "nexus_tooling_preventive_plans",
    fields: [
      "plan_code", "asset_id", "title", "checklist",
      "frequency_value", "frequency_unit", "start_date",
      "next_due_date", "estimated_duration_minutes",
      "responsible_id", "active",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  tooling_calendar: {
    table: "nexus_tooling_occurrences",
    fields: [
      "plan_id", "asset_id", "due_date", "status",
      "note_id", "completed_at",
    ],
    orderColumn: "due_date",
  },

  logistics: {
    table: "nexus_logistics_items",
    fields: [
      "item_code",
      "description",
      "unit",
      "location",
      "min_stock",
      "current_stock",
    ],
    searchField: "description",
    orderColumn: "created_at",
  },

  logistics_movements: {
    table: "nexus_logistics_movements",
    fields: [
      "item_id",
      "movement_type",
      "quantity",
      "origin",
      "destination",
      "document_number",
      "responsible",
      "movement_at",
      "notes",
    ],
    searchField: "document_number",
    orderColumn: "movement_at",
  },

  maintenance: {
    table: "nexus_maintenance_assets",
    fields: [
      "asset_code",
      "name",
      "description",
      "location",
      "criticality",
      "status",
    ],
    searchField: "name",
    orderColumn: "created_at",
  },

  maintenance_orders: {
    table: "nexus_maintenance_work_orders",
    fields: [
      "asset_id",
      "order_number",
      "order_type",
      "title",
      "description",
      "priority",
      "status",
      "requested_by",
      "responsible",
      "planned_date",
      "started_at",
      "completed_at",
      "notes",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  maintenance_plans: {
    table: "nexus_maintenance_plans",
    fields: [
      "asset_id",
      "title",
      "description",
      "frequency_value",
      "frequency_unit",
      "start_date",
      "next_date",
      "responsible",
      "active",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  training: {
    table: "nexus_training_courses",
    fields: [
      "course_code",
      "title",
      "description",
      "workload_hours",
      "validity_months",
      "active",
    ],
    searchField: "title",
    orderColumn: "created_at",
  },

  training_records: {
    table: "nexus_training_records",
    fields: [
      "course_id",
      "employee_code",
      "employee_name",
      "training_date",
      "expiration_date",
      "result",
      "instructor",
      "attendance",
      "notes",
      "status",
    ],
    searchField: "employee_name",
    orderColumn: "created_at",
  },
};

const MODULE_KEYS: Record<string, string[]> = {
  production: ["production", "production_records"],
  quality: ["quality", "quality_inspections", "quality_actions"],
  engineering: ["engineering", "engineering_changes", "engineering_documents"],
  tooling: ["tooling", "tooling_notes", "tooling_plans", "tooling_calendar"],
  logistics: ["logistics", "logistics_movements"],
  maintenance: ["maintenance", "maintenance_orders", "maintenance_plans"],
  training: ["training", "training_records"],
};

// ============================================================
// PERMISSÕES
// ============================================================

const ROLE_MODULES: Record<string, string[]> = {
  engenharia: ["engineering", "reports"],
  ferramentaria: ["tooling", "reports"],
  qualidade: ["quality"],
  producao: ["production"],
  employee: ["production"],
  logistica: ["logistics"],
  logistics: ["logistics"],
  manutencao: ["maintenance"],
  maintenance: ["maintenance"],
  treinamento: ["training"],
  training: ["training"],
};

function canUseModule(role: string, module: string, isOwner: boolean): boolean {
  if (isOwner) return true;
  if (["company_admin", "admin"].includes(role)) return true;
  return (ROLE_MODULES[role] || []).includes(module);
}

async function fetchAllRows(query: any, tableName: string): Promise<any[]> {
  const rows: any[] = [];

  for (let offset = 0; offset < MAX_ROWS; offset += PAGE_SIZE) {
    const { data, error } = await query.range(offset, offset + PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Falha ao consultar ${tableName}: ${error.message}`);
    }

    const batch = data || [];
    rows.push(...batch);

    if (batch.length < PAGE_SIZE) return rows;
  }

  throw new Error("A consulta ultrapassou 50 mil registros. Restrinja o período.");
}

// ============================================================
// SUGESTÕES / AUTOCOMPLETE DE CÓDIGOS
// ============================================================

async function getModuleSuggestions(
  tenant: SupabaseClient,
  companyId: string,
  queryText: string,
  suggestionType: string,
): Promise<any[]> {
  const search = safeText(queryText, 100);

  if (search.length < 2) return [];

  const pattern = `%${search}%`;
  const results: any[] = [];

  const sources: Record<string, Array<{
    table: string;
    codeField: string;
    descriptionField: string;
    label: string;
  }>> = {
    parts: [
      {
        table: "nexus_logistics_items",
        codeField: "item_code",
        descriptionField: "description",
        label: "Material",
      },
      {
        table: "nexus_production_orders",
        codeField: "product_code",
        descriptionField: "product_name",
        label: "Produto",
      },
    ],
    tooling: [
      {
        table: "nexus_tooling_assets",
        codeField: "asset_code",
        descriptionField: "name",
        label: "Ferramenta",
      },
    ],
    maintenance: [
      {
        table: "nexus_maintenance_assets",
        codeField: "asset_code",
        descriptionField: "name",
        label: "Equipamento",
      },
    ],
    all: [
      {
        table: "nexus_logistics_items",
        codeField: "item_code",
        descriptionField: "description",
        label: "Material",
      },
      {
        table: "nexus_production_orders",
        codeField: "product_code",
        descriptionField: "product_name",
        label: "Produto",
      },
      {
        table: "nexus_tooling_assets",
        codeField: "asset_code",
        descriptionField: "name",
        label: "Ferramenta",
      },
      {
        table: "nexus_maintenance_assets",
        codeField: "asset_code",
        descriptionField: "name",
        label: "Equipamento",
      },
    ],
  };

  const selectedSources = sources[suggestionType] || sources.all;

  for (const source of selectedSources) {
    const { data, error } = await tenant
      .from(source.table)
      .select(`id,${source.codeField},${source.descriptionField}`)
      .eq("company_id", companyId)
      .or(`${source.codeField}.ilike.${pattern},${source.descriptionField}.ilike.${pattern}`)
      .limit(15);

    if (error) {
      console.warn(
        `NEXUS autocomplete: consulta ignorada em ${source.table}:`,
        error.message,
      );
      continue;
    }

    for (const row of data || []) {
      results.push({
        id: row.id,
        code: row[source.codeField] || "",
        description: row[source.descriptionField] || "",
        type: source.label,
        source: source.table,
      });
    }
  }

  const unique = new Map<string, any>();

  for (const item of results) {
    const key = `${item.source}:${item.id}`;
    unique.set(key, item);
  }

  return Array.from(unique.values()).slice(0, 40);
}

// ============================================================
// INTEGRAÇÕES - AUTORIZAÇÃO E CONFIGURAÇÃO
// ============================================================

async function checkIntegrationModule(
  admin: SupabaseClient,
  companyId: string,
): Promise<boolean> {
  const { data, error } = await admin
    .from("company_modules")
    .select("enabled")
    .eq("company_id", companyId)
    .eq("module_id", "integrations")
    .maybeSingle();

  if (error) throw new Error("Não foi possível verificar o módulo Integrações.");
  return data?.enabled === true;
}

async function checkProviderEnabled(
  admin: SupabaseClient,
  companyId: string,
  provider: IntegrationProvider,
): Promise<boolean> {
  const { data, error } = await admin
    .from("nexus_company_integration_entitlements")
    .select("enabled")
    .eq("company_id", companyId)
    .eq("provider", provider)
    .maybeSingle();

  if (error) throw new Error("Não foi possível verificar a habilitação da integração.");
  return data?.enabled === true;
}

async function getIntegrationRecord(
  admin: SupabaseClient,
  companyId: string,
  provider: IntegrationProvider,
) {
  const { data, error } = await admin
    .from("nexus_company_integration_secrets")
    .select("config_public,secret_ciphertext,status,last_tested_at,last_error")
    .eq("company_id", companyId)
    .eq("provider", provider)
    .maybeSingle();

  if (error) throw new Error("Não foi possível consultar a configuração da integração.");
  return data;
}

function validatePowerBiConfig(config: any) {
  const tenant_id = safeText(config.tenant_id, 200);
  const client_id = safeText(config.client_id, 200);
  const workspace_id = safeText(config.workspace_id, 200);
  const dataset_id = safeText(config.dataset_id, 200);
  const refresh_mode = safeText(config.refresh_mode || "manual", 30);
  const refresh_frequency = safeText(config.refresh_frequency || "daily", 30);

  if (!tenant_id || !client_id || !workspace_id || !dataset_id) {
    throw new Error(
      "Preencha Tenant ID, Client ID, Workspace ID e Dataset ID do Power BI.",
    );
  }

  if (!["manual", "scheduled"].includes(refresh_mode)) {
    throw new Error("Modo de atualização do Power BI inválido.");
  }

  if (!["hourly", "daily", "weekly"].includes(refresh_frequency)) {
    throw new Error("Frequência de atualização inválida.");
  }

  const rawTables = Array.isArray(config.selected_tables)
    ? config.selected_tables.map((t: unknown) => safeText(t, 80))
    : [];
  const selected_tables = rawTables.filter((t: string) =>
    (POWERBI_ALLOWED_TABLES as readonly string[]).includes(t)
  );

  return {
    tenant_id,
    client_id,
    workspace_id,
    dataset_id,
    refresh_mode,
    refresh_frequency,
    selected_tables: selected_tables.length
      ? selected_tables
      : [...POWERBI_ALLOWED_TABLES],
  };
}

function validateSapConfig(config: any) {
  const endpoint = validateSapUrl(config.endpoint);
  const environment = safeText(config.environment || "cloud", 30);
  const client = safeText(config.client, 100);
  const service_path = safeText(config.service_path, 1000);
  const auth_type = safeText(config.auth_type || "basic", 30);

  if (!["cloud", "on_premise"].includes(environment)) {
    throw new Error("Ambiente SAP inválido.");
  }

  if (!["basic", "bearer"].includes(auth_type)) {
    throw new Error("Tipo de autenticação SAP inválido.");
  }

  if (!service_path || !service_path.startsWith("/")) {
    throw new Error("Informe o caminho do serviço SAP iniciado por /.");
  }

  if (service_path.includes("..")) {
    throw new Error("Caminho de serviço inválido.");
  }

  return {
    endpoint,
    environment,
    client,
    service_path,
    auth_type,
  };
}

// ============================================================
// TESTE E PUSH POWER BI
// ============================================================

async function powerBiToken(config: any, secrets: any): Promise<string> {
  const tokenResponse = await integrationFetch(
    `https://login.microsoftonline.com/${encodeURIComponent(config.tenant_id)}/oauth2/v2.0/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: config.client_id,
        client_secret: secrets.client_secret,
        scope: "https://analysis.windows.net/powerbi/api/.default",
      }),
    },
  );
  if (!tokenResponse.ok) {
    await tokenResponse.body?.cancel();
    throw new Error(
      "Falha na autenticação Microsoft. Verifique Tenant ID, Client ID, Client Secret e permissões da aplicação.",
    );
  }
  const tokenData = await tokenResponse.json();
  const accessToken = tokenData.access_token;
  if (!accessToken) throw new Error("A Microsoft não retornou um token válido.");
  return accessToken;
}

async function powerBiPush(
  config: any,
  secrets: any,
  tables: Array<{ nome: string; colunas: string[]; linhas: any[] }>,
): Promise<any> {
  const accessToken = await powerBiToken(config, secrets);
  const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
  const base = `https://api.powerbi.com/v1.0/myorg/groups/${encodeURIComponent(config.workspace_id)}/datasets/${encodeURIComponent(config.dataset_id)}`;

  const tablesRes = await integrationFetch(`${base}/tables`, { headers });
  if (!tablesRes.ok) {
    await tablesRes.body?.cancel();
    throw new Error("Não foi possível ler as tabelas do dataset no Power BI.");
  }
  const tablesData = await tablesRes.json();
  const existentes = new Set((tablesData.value || []).map((t: any) => String(t.name || "").toLowerCase()));

  const resumo: any[] = [];
  for (const tabela of tables) {
    if (!existentes.has(tabela.nome.toLowerCase())) {
      resumo.push({ tabela: tabela.nome, enviado: false, motivo: "Tabela não existe no dataset" });
      continue;
    }
    if (!tabela.linhas.length) {
      resumo.push({ tabela: tabela.nome, enviado: true, linhas: 0 });
      continue;
    }
    const bands = tabela.linhas;
    const fields = tabela.colunas;
    for (let i = 0; i < bands.length; i += 500) {
      const parte = bands.slice(i, i + 500);
      const body = {
        rows: parte.map((r) => {
          const out: Record<string, unknown> = {};
          for (const c of fields) out[c] = r[c] === undefined ? null : r[c];
          return out;
        }),
      };
      const push = await integrationFetch(`${base}/tables/${encodeURIComponent(tabela.nome)}/rows`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!push.ok) {
        const txt = await push.text().catch(() => "");
        throw new Error(`Power BI recusou ${tabela.nome} (HTTP ${push.status}): ${txt.slice(0, 300)}`);
      }
      await push.body?.cancel().catch(() => {});
    }
    resumo.push({ tabela: tabela.nome, enviado: true, linhas: bands.length });
  }
  return { tables: resumo };
}

async function testPowerBi(config: any, secrets: any) {
  const accessToken = await powerBiToken(config, secrets);
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
  };

  const workspaceResponse = await integrationFetch(
    `https://api.powerbi.com/v1.0/myorg/groups/${encodeURIComponent(config.workspace_id)}`,
    { headers },
  );

  if (!workspaceResponse.ok) {
    await workspaceResponse.body?.cancel();
    throw new Error(
      "Autenticação realizada, mas não foi possível acessar o Workspace. Verifique as permissões da aplicação no Power BI.",
    );
  }
  await workspaceResponse.body?.cancel();

  const datasetResponse = await integrationFetch(
    `https://api.powerbi.com/v1.0/myorg/groups/${encodeURIComponent(config.workspace_id)}/datasets/${encodeURIComponent(config.dataset_id)}`,
    { headers },
  );

  if (!datasetResponse.ok) {
    await datasetResponse.body?.cancel();
    throw new Error(
      "Workspace acessível, mas Dataset não encontrado ou sem permissão.",
    );
  }
  await datasetResponse.body?.cancel();

  return {
    success: true,
    message: "Autenticação Microsoft, Workspace e Dataset validados.",
  };
}

// ============================================================
// TESTE SAP
// ============================================================

async function testSap(config: any, secrets: any) {
  const base = validateSapUrl(config.endpoint);
  const servicePath = config.service_path.startsWith("/")
    ? config.service_path
    : `/${config.service_path}`;

  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (config.auth_type === "basic") {
    if (!secrets.username || !secrets.password) {
      throw new Error("Informe usuário e senha técnica do SAP.");
    }
    headers.Authorization =
      `Basic ${btoa(`${secrets.username}:${secrets.password}`)}`;
  } else {
    if (!secrets.access_token) {
      throw new Error("Informe o token de acesso do SAP.");
    }
    headers.Authorization = `Bearer ${secrets.access_token}`;
  }

  if (config.client) {
    headers["sap-client"] = config.client;
  }

  const response = await integrationFetch(
    `${base}${servicePath}`,
    { method: "GET", headers },
  );

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(
      `O SAP respondeu HTTP ${response.status}. Verifique endpoint, serviço e credenciais.`,
    );
  }
  await response.body?.cancel();

  return {
    success: true,
    message: "Conexão com o serviço SAP validada.",
  };
}

// ============================================================
// EDGE FUNCTION
// ============================================================

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return reply({ error: "Método não permitido." }, 405);
  }

  let admin: SupabaseClient | null = null;
  let actionName = "desconhecida";
  let companyIdForLog: string | null = null;
  let userIdForLog: string | null = null;

  try {
    // 1. CENTRAL
    const centralUrl = requiredEnv("SUPABASE_URL");
    const centralServiceKey =
      Deno.env.get("NEXUS_SERVICE_ROLE_KEY") ||
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!centralServiceKey) {
      throw new Error("Configure NEXUS_SERVICE_ROLE_KEY nos secrets.");
    }

    const authorization = req.headers.get("Authorization") || "";

    if (!authorization.startsWith("Bearer ")) {
      return reply({ error: "Sessão não encontrada. Entre novamente." }, 401);
    }

    const token = authorization.slice(7).trim();
    if (!token) return reply({ error: "Token inválido." }, 401);

    admin = createClient(centralUrl, centralServiceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // 2. AUTENTICAÇÃO
    const { data: authData, error: authError } =
      await admin.auth.getUser(token);

    if (authError || !authData.user) {
      return reply({ error: "Sessão inválida. Entre novamente." }, 401);
    }

    // 3. PERFIL
    const { data: profile, error: profileError } = await admin
      .from("profiles")
      .select("id,role,active,company_id")
      .eq("id", authData.user.id)
      .maybeSingle();

    if (profileError) throw new Error("Falha ao consultar perfil.");
    if (!profile || profile.active !== true) {
      return reply({ error: "Perfil inexistente ou inativo." }, 403);
    }

    userIdForLog = authData.user.id;

    const body = await req.json();
    const action = safeText(body.action, 100);
    actionName = action || "desconhecida";
    companyIdForLog = safeText(body.company_id, 50) || profile.company_id || null;
    const isOwner = profile.role === "owner";

    // ========================================================
    // 4. OWNER - HABILITAÇÃO DAS INTEGRAÇÕES
    // ========================================================

    if (OWNER_INTEGRATION_ACTIONS.has(action)) {
      if (!isOwner) {
        return reply({
          error: "Somente o Owner pode habilitar ou desabilitar integrações.",
        }, 403);
      }

      const companyId = safeText(body.company_id, 50);

      if (!UUID_RE.test(companyId)) {
        return reply({ error: "Selecione uma empresa válida." }, 400);
      }

      const { data: company, error: companyError } = await admin
        .from("companies")
        .select("id")
        .eq("id", companyId)
        .maybeSingle();

      if (companyError) throw companyError;
      if (!company) return reply({ error: "Empresa não encontrada." }, 404);

      if (action === "integration_entitlements_list") {
        const { data, error } = await admin
          .from("nexus_company_integration_entitlements")
          .select("provider,enabled,enabled_at,updated_at")
          .eq("company_id", companyId);

        if (error) throw new Error("Falha ao consultar habilitações.");

        return reply({
          entitlements: INTEGRATION_PROVIDERS.map((provider) => {
            const item = (data || []).find(
              (row: any) => row.provider === provider,
            );

            return {
              provider,
              enabled: item?.enabled === true,
              enabled_at: item?.enabled_at || null,
              updated_at: item?.updated_at || null,
            };
          }),
        });
      }

      if (action === "integration_entitlement_set") {
        const provider = body.provider;
        const enabled = body.enabled;

        if (!validProvider(provider) || typeof enabled !== "boolean") {
          return reply({
            error: "Informe uma integração e um estado válido.",
          }, 400);
        }

        const now = new Date().toISOString();

        const { error } = await admin
          .from("nexus_company_integration_entitlements")
          .upsert({
            company_id: companyId,
            provider,
            enabled,
            enabled_by: authData.user.id,
            enabled_at: enabled ? now : null,
            updated_at: now,
          }, {
            onConflict: "company_id,provider",
          });

        if (error) throw new Error("Não foi possível atualizar a habilitação.");

        return reply({
          success: true,
          provider,
          enabled,
          message: enabled
            ? "Integração habilitada para a empresa."
            : "Integração desabilitada para a empresa.",
        });
      }
    }

    // OWNER NÃO PODE ALTERAR DADOS OPERACIONAIS
    if (isOwner && WRITE_ACTIONS.has(action)) {
      return reply({
        error:
          "A pré-visualização do Owner é somente leitura. Entre como administrador da empresa para realizar alterações.",
      }, 403);
    }

    // ========================================================
    // 5. OWNER - CONEXÕES DOS BANCOS DAS EMPRESAS
    // ========================================================

    if (OWNER_ACTIONS.has(action)) {
      if (!isOwner) {
        return reply({
          error: "Somente o Owner pode administrar conexões de bancos.",
        }, 403);
      }

      if (action === "list") {
        const { data, error } = await admin
          .from("nexus_company_connections")
          .select(
            "company_id,project_url,publishable_key,status,last_tested_at,last_error,updated_at",
          )
          .order("updated_at", { ascending: false });

        if (error) throw error;
        return reply({ connections: data || [] });
      }

      const companyId = safeText(body.company_id, 50);

      if (!UUID_RE.test(companyId)) {
        return reply({ error: "Selecione uma empresa válida." }, 400);
      }

      if (action === "delete") {
        const { error } = await admin
          .from("nexus_company_connections")
          .delete()
          .eq("company_id", companyId);

        if (error) throw error;
        return reply({ success: true, message: "Conexão removida." });
      }

      if (action === "save") {
        const projectUrl = normalizeProjectUrl(body.project_url);
        const publishableKey = safeText(body.publishable_key, 4096);
        const serviceRoleKey = safeText(body.service_role_key, 8192);

        if (!publishableKey) {
          return reply({ error: "Informe a chave publicável." }, 400);
        }

        const { data: company, error: companyError } = await admin
          .from("companies")
          .select("id")
          .eq("id", companyId)
          .maybeSingle();

        if (companyError) throw companyError;
        if (!company) return reply({ error: "Empresa não encontrada." }, 404);

        const { data: previous, error: previousError } = await admin
          .from("nexus_company_connections")
          .select("secret_ciphertext")
          .eq("company_id", companyId)
          .maybeSingle();

        if (previousError) throw previousError;

        if (!serviceRoleKey && !previous?.secret_ciphertext) {
          return reply({
            error: "Informe a chave service_role para cadastrar a conexão.",
          }, 400);
        }

        const ciphertext = serviceRoleKey
          ? await encryptSecret(serviceRoleKey)
          : previous!.secret_ciphertext;

        const { error } = await admin
          .from("nexus_company_connections")
          .upsert({
            company_id: companyId,
            project_url: projectUrl,
            publishable_key: publishableKey,
            secret_ciphertext: ciphertext,
            status: "pending",
            last_error: null,
            updated_at: new Date().toISOString(),
          }, {
            onConflict: "company_id",
          });

        if (error) throw error;

        return reply({
          success: true,
          message: "Conexão salva. Chave secreta criptografada.",
        });
      }

      if (action === "test") {
        const { data: connection, error } = await admin
          .from("nexus_company_connections")
          .select("project_url,secret_ciphertext")
          .eq("company_id", companyId)
          .maybeSingle();

        if (error) throw error;
        if (!connection) {
          return reply({ error: "Nenhuma conexão cadastrada." }, 404);
        }

        const secret = await decryptSecret(connection.secret_ciphertext);
        const base = normalizeProjectUrl(connection.project_url);

        const response = await fetch(`${base}/rest/v1/`, {
          method: "GET",
          headers: {
            apikey: secret,
            Authorization: `Bearer ${secret}`,
            Accept: "application/openapi+json",
          },
          signal: AbortSignal.timeout(15000),
        });

        if (!response.ok) {
          const detail = `O projeto respondeu HTTP ${response.status}. Verifique URL e chave.`;

          await admin.from("nexus_company_connections").update({
            status: "error",
            last_tested_at: new Date().toISOString(),
            last_error: detail,
          }).eq("company_id", companyId);

          return reply({ error: detail, status: response.status }, 400);
        }

        await response.body?.cancel();

        await admin.from("nexus_company_connections").update({
          status: "connected",
          last_tested_at: new Date().toISOString(),
          last_error: null,
        }).eq("company_id", companyId);

        return reply({
          success: true,
          message: "Conexão testada com sucesso!",
        });
      }
    }

    // ========================================================
    // 6. VALIDAR AÇÕES E EMPRESA
    // ========================================================

    if (!TENANT_ACTIONS.has(action)) {
      return reply({ error: "Ação não reconhecida." }, 400);
    }

    const companyId = safeText(body.company_id, 50);

    if (!UUID_RE.test(companyId)) {
      return reply({ error: "Empresa não identificada." }, 400);
    }

    if (
      !isOwner &&
      (!profile.company_id || profile.company_id !== companyId)
    ) {
      return reply({
        error: "Acesso negado: você só pode consultar os dados da sua empresa.",
      }, 403);
    }

    const allowedRoles = [
      "company_admin", "admin", "engenharia", "qualidade",
      "ferramentaria", "producao", "logistica", "manutencao",
      "treinamento", "logistics", "maintenance", "training", "employee",
    ];

    if (!isOwner && !allowedRoles.includes(profile.role)) {
      return reply({ error: "Seu perfil não possui permissão de acesso." }, 403);
    }

    // ========================================================
    // 7. EMPRESA E LICENÇA
    // ========================================================

    const { data: company, error: companyError } = await admin
      .from("companies")
      .select("id,is_active,license_expires_at")
      .eq("id", companyId)
      .maybeSingle();

    if (companyError) throw companyError;

    if (!company || company.is_active !== true) {
      return reply({ error: "Empresa inexistente ou inativa." }, 404);
    }

    if (
      company.license_expires_at &&
      company.license_expires_at < new Date().toISOString().slice(0, 10)
    ) {
      return reply({ error: "A licença desta empresa está vencida." }, 403);
    }

    // ========================================================
    // 8. CONFIGURAÇÃO POWER BI E SAP - ADMIN DA EMPRESA
    // ========================================================

    const integrationActions = [
      "integration_config_get",
      "integration_config_save",
      "integration_config_test",
      "integration_config_push",
      "integration_config_sync",
    ];

    if (integrationActions.includes(action)) {
      if (!["company_admin", "admin"].includes(profile.role)) {
        return reply({
          error: "Somente o administrador da empresa pode configurar integrações.",
        }, 403);
      }

      const moduleEnabled = await checkIntegrationModule(admin, companyId);

      if (!moduleEnabled) {
        return reply({
          error: "O módulo Integrações ainda não foi habilitado para esta empresa.",
        }, 403);
      }

      const provider = body.provider;

      if (!validProvider(provider)) {
        return reply({ error: "Selecione Power BI ou SAP." }, 400);
      }

      const providerEnabled = await checkProviderEnabled(
        admin,
        companyId,
        provider,
      );

      if (!providerEnabled) {
        return reply({
          error: `A integração ${provider.toUpperCase()} não foi habilitada pelo Owner.`,
        }, 403);
      }

      if (action === "integration_config_get") {
        const record = await getIntegrationRecord(admin, companyId, provider);

        return reply({
          provider,
          enabled: true,
          configured: !!record,
          config: record?.config_public || {},
          status: record?.status || "not_configured",
          last_tested_at: record?.last_tested_at || null,
          last_error: record?.last_error || null,
        });
      }

      if (action === "integration_config_save") {
        if (!isObject(body.config) || !isObject(body.secrets)) {
          return reply({
            error: "Envie os campos de configuração e credenciais.",
          }, 400);
        }

        const previous = await getIntegrationRecord(admin, companyId, provider);
        const oldSecrets = previous?.secret_ciphertext
          ? JSON.parse(await decryptSecret(previous.secret_ciphertext))
          : {};

        let publicConfig: Record<string, any>;
        let secretConfig: Record<string, any>;

        if (provider === "powerbi") {
          publicConfig = validatePowerBiConfig(body.config);
          secretConfig = {
            ...oldSecrets,
            client_secret: safeText(
              body.secrets.client_secret || oldSecrets.client_secret,
              4000,
            ),
          };
          if (!secretConfig.client_secret) {
            return reply({ error: "Informe o Client Secret do Power BI." }, 400);
          }
        } else {
          publicConfig = validateSapConfig(body.config);
          secretConfig = { ...oldSecrets };

          if (publicConfig.auth_type === "basic") {
            secretConfig.username = safeText(body.secrets.username || oldSecrets.username, 300);
            secretConfig.password = safeText(body.secrets.password || oldSecrets.password, 4000);
            if (!secretConfig.username || !secretConfig.password) {
              return reply({ error: "Informe usuário e senha técnica do SAP." }, 400);
            }
            delete secretConfig.access_token;
          } else {
            secretConfig.access_token = safeText(body.secrets.access_token || oldSecrets.access_token, 4000);
            if (!secretConfig.access_token) {
              return reply({ error: "Informe o token de acesso SAP." }, 400);
            }
            delete secretConfig.username;
            delete secretConfig.password;
          }
        }

        const ciphertext = await encryptSecret(JSON.stringify(secretConfig));

        const { error } = await admin
          .from("nexus_company_integration_secrets")
          .upsert({
            company_id: companyId,
            provider,
            config_public: publicConfig,
            secret_ciphertext: ciphertext,
            status: "configured",
            last_error: null,
            updated_at: new Date().toISOString(),
          }, {
            onConflict: "company_id,provider",
          });

        if (error) {
          console.error("NEXUS integration save:", error);
          await logFailure(admin, {
            company_id: companyId, action, user_id: userIdForLog,
            message: error.message || "Falha ao salvar integração.",
            details: error.details || error.hint || "",
          });
          throw new Error("Não foi possível salvar a configuração da integração.");
        }

        return reply({
          success: true,
          provider,
          message: `Configuração ${provider.toUpperCase()} salva com credenciais criptografadas.`,
        });
      }

      if (action === "integration_config_push") {
        if (provider !== "powerbi") {
          return reply({ error: "O envio de dados só existe para o Power BI." }, 400);
        }
        const record = await getIntegrationRecord(admin, companyId, provider);
        if (!record?.secret_ciphertext) {
          return reply({ error: "Configure e salve o Power BI antes de enviar." }, 404);
        }
        try {
          const secrets = JSON.parse(await decryptSecret(record.secret_ciphertext));

          const { data: pushConnection, error: pushConnectionError } = await admin
            .from("nexus_company_connections")
            .select("project_url,secret_ciphertext")
            .eq("company_id", companyId)
            .maybeSingle();

          if (pushConnectionError) throw pushConnectionError;
          if (!pushConnection) {
            throw new Error("O banco desta empresa ainda não está conectado no painel Owner.");
          }

          const tenant = createTenantClient(
            normalizeProjectUrl(pushConnection.project_url),
            await decryptSecret(pushConnection.secret_ciphertext),
          );

          const defs: Array<{ nome: string; colunas: string[]; tabela: string }> = [
            { nome: "production_entries", colunas: ["id","company_id","employee_id","activity","piece_code","quantity","shift","production_date","created_at","operator_registration","has_complaint","complaint_description","nonconformities"], tabela: "production_entries" },
            { nome: "production_orders", colunas: ["id","order_code","product_code","product_name","planned_quantity","produced_quantity","rejected_quantity","line_name","shift_name","status","planned_start","planned_end","started_at","completed_at","notes"], tabela: "nexus_production_orders" },
            { nome: "production_records", colunas: ["id","order_id","production_date","shift_name","line_name","product_code","quantity","rejected_quantity","operator_id","downtime_minutes","notes"], tabela: "nexus_production_records" },
            { nome: "quality_nonconformities", colunas: ["id","ncr_code","title","description","source","severity","status","product_code","lot_code","area","detected_at","responsible_id","root_cause","containment_action","corrective_action","preventive_action","due_date","closed_at"], tabela: "nexus_quality_nonconformities" },
            { nome: "quality_inspections", colunas: ["id","inspection_code","inspection_type","reference_code","product_code","lot_code","inspected_quantity","approved_quantity","rejected_quantity","result","inspector_id","inspected_at","notes"], tabela: "nexus_quality_inspections" },
            { nome: "logistics_items", colunas: ["id","item_code","description","unit","location","current_stock","min_stock"], tabela: "nexus_logistics_items" },
            { nome: "logistics_movements", colunas: ["id","item_id","movement_type","quantity","origin","destination","document_number","responsible","movement_at","notes"], tabela: "nexus_logistics_movements" },
            { nome: "maintenance_orders", colunas: ["id","asset_id","order_number","order_type","title","description","priority","status","requested_by","responsible","planned_date","started_at","completed_at","notes"], tabela: "nexus_maintenance_work_orders" },
            { nome: "tooling_assets", colunas: ["id","asset_code","name","description","tool_type","serial_number","location","line_name","status","acquisition_date","last_preventive_at","next_preventive_at"], tabela: "nexus_tooling_assets" },
            { nome: "training_records", colunas: ["id","course_id","employee_code","employee_name","training_date","expiration_date","result","instructor","attendance","notes","status"], tabela: "nexus_training_records" },
          ];

          const configuredTables = Array.isArray(record.config_public?.selected_tables)
            ? record.config_public.selected_tables
            : [];
          const requestedTables = Array.isArray(body.tables)
            ? body.tables.map((t: unknown) => safeText(t, 80))
            : configuredTables;
          const defsFiltrados = requestedTables.length
            ? defs.filter((d) => requestedTables.includes(d.nome))
            : defs;

          const conjuntos: Array<{ nome: string; colunas: string[]; linhas: any[] }> = [];
          for (const d of defsFiltrados) {
            let linhas: any[] = [];
            try {
              linhas = await fetchAllRows(
                tenant.from(d.tabela).select(d.colunas.join(",")).eq("company_id", companyId).order("id"),
                d.tabela,
              );
            } catch (readError) {
              console.error("Power BI:", readError);
            }
            conjuntos.push({ nome: d.nome, colunas: d.colunas, linhas });
          }

          const res = await powerBiPush(record.config_public, secrets, conjuntos);
          await admin.from("nexus_company_integration_secrets").update({
            status: "connected",
            last_error: null,
            updated_at: new Date().toISOString(),
          }).eq("company_id", companyId).eq("provider", provider);
          await admin.from("nexus_integrations").update({
            last_sync_at: new Date().toISOString(),
            status: "connected",
            last_error: null,
            updated_at: new Date().toISOString(),
          }).eq("company_id", companyId).eq("provider", provider);
          return reply({ success: true, provider, message: "Dados enviados ao Power BI.", result: res });
        } catch (pushError) {
          const safeError = pushError instanceof Error ? pushError.message.slice(0, 500) : "Falha ao enviar ao Power BI.";
          await admin.from("nexus_company_integration_secrets").update({
            last_error: safeError, updated_at: new Date().toISOString(),
          }).eq("company_id", companyId).eq("provider", provider);
          await admin.from("nexus_integrations").update({
            last_error: safeError, updated_at: new Date().toISOString(),
          }).eq("company_id", companyId).eq("provider", provider);
          return reply({ success: false, provider, error: safeError }, 400);
        }
      }

      if (action === "integration_config_sync") {
        if (provider !== "sap") {
          return reply({ error: "A sincronização SAP está disponível apenas para o provedor SAP." }, 400);
        }

        const direction = safeText(body.direction || "pull", 10);
        const resource = safeText(body.resource || body.module_id || "logistics", 80);

        if (!["pull", "push"].includes(direction)) {
          return reply({ error: "Informe direction como 'pull' (receber) ou 'push' (enviar)." }, 400);
        }

        const spec = MODULE_TABLES[resource];
        if (!spec) {
          return reply({ error: `Recurso inválido para sincronização: ${resource}.` }, 400);
        }

        const record = await getIntegrationRecord(admin, companyId, provider);
        if (!record?.secret_ciphertext) {
          return reply({ error: "Configure e salve o SAP antes de sincronizar." }, 404);
        }

        try {
          const config = record.config_public;
          const secrets = JSON.parse(await decryptSecret(record.secret_ciphertext));
          const base = validateSapUrl(config.endpoint);
          const customPath = safeText(body.service_path || config.service_path, 1000);
          const servicePath = customPath.startsWith("/") ? customPath : `/${customPath}`;

          const headers: Record<string, string> = {
            Accept: "application/json",
            "Content-Type": "application/json",
          };
          if (config.auth_type === "basic") {
            headers.Authorization = `Basic ${btoa(`${secrets.username}:${secrets.password}`)}`;
          } else {
            headers.Authorization = `Bearer ${secrets.access_token}`;
          }
          if (config.client) headers["sap-client"] = config.client;

          const { data: syncConn, error: syncConnError } = await admin
            .from("nexus_company_connections")
            .select("project_url,secret_ciphertext")
            .eq("company_id", companyId)
            .maybeSingle();
          if (syncConnError) throw syncConnError;
          if (!syncConn) throw new Error("Banco da empresa não conectado.");
          const tenant = createTenantClient(
            normalizeProjectUrl(syncConn.project_url),
            await decryptSecret(syncConn.secret_ciphertext),
          );

          let processed = 0;

          if (direction === "push") {
            const rows = await fetchAllRows(
              tenant.from(spec.table).select(spec.fields.join(",")).eq("company_id", companyId).order("id"),
              spec.table,
            );
            const sapRes = await integrationFetch(`${base}${servicePath}`, {
              method: "POST",
              headers,
              body: JSON.stringify({ company_id: companyId, resource, rows }),
            });
            if (!sapRes.ok) {
              const txt = await sapRes.text().catch(() => "");
              throw new Error(`SAP recusou envio (HTTP ${sapRes.status}): ${txt.slice(0, 300)}`);
            }
            await sapRes.body?.cancel().catch(() => {});
            processed = rows.length;
          } else {
            const sapRes = await integrationFetch(`${base}${servicePath}`, { method: "GET", headers });
            if (!sapRes.ok) {
              await sapRes.body?.cancel().catch(() => {});
              throw new Error(`SAP respondeu HTTP ${sapRes.status} ao buscar dados.`);
            }
            const json = await sapRes.json();
            const rawItems: any[] = Array.isArray(json)
              ? json
              : Array.isArray(json?.value)
                ? json.value
                : Array.isArray(json?.d?.results)
                  ? json.d.results
                  : [];

            for (const item of rawItems) {
              const payload: Record<string, unknown> = { company_id: companyId };
              for (const field of spec.fields) {
                if (Object.prototype.hasOwnProperty.call(item, field)) {
                  payload[field] = item[field] === "" ? null : item[field];
                }
              }
              if (Object.keys(payload).length > 1) {
                const { error: insErr } = await tenant.from(spec.table).insert(payload);
                if (!insErr) processed++;
              }
            }
          }

          await admin.from("nexus_integrations").update({
            last_sync_at: new Date().toISOString(),
            status: "connected",
            last_error: null,
            updated_at: new Date().toISOString(),
          }).eq("company_id", companyId).eq("provider", provider);

          return reply({
            success: true,
            provider,
            direction,
            resource,
            processed,
            message: direction === "push"
              ? `${processed} registro(s) enviado(s) para o SAP.`
              : `${processed} registro(s) recebido(s) do SAP.`,
          });
        } catch (syncError) {
          const safeError = syncError instanceof Error ? syncError.message.slice(0, 500) : "Falha na sincronização SAP.";
          await admin.from("nexus_company_integration_secrets").update({
            last_error: safeError,
            updated_at: new Date().toISOString(),
          }).eq("company_id", companyId).eq("provider", provider);
          return reply({ success: false, provider, error: safeError }, 400);
        }
      }

      if (action === "integration_config_test") {
        const record = await getIntegrationRecord(admin, companyId, provider);

        if (!record?.secret_ciphertext) {
          return reply({
            error: "Configure e salve a integração antes de testar.",
          }, 404);
        }

        let testResult: any;

        try {
          const secrets = JSON.parse(await decryptSecret(record.secret_ciphertext));
          testResult = provider === "powerbi"
            ? await testPowerBi(record.config_public, secrets)
            : await testSap(record.config_public, secrets);
        } catch (testError) {
          const safeError = testError instanceof Error
            ? testError.message.slice(0, 500)
            : "Falha ao testar conexão.";

          await admin
            .from("nexus_company_integration_secrets")
            .update({
              status: "error",
              last_tested_at: new Date().toISOString(),
              last_error: safeError,
              updated_at: new Date().toISOString(),
            })
            .eq("company_id", companyId)
            .eq("provider", provider);

          return reply({ success: false, provider, status: "error", error: safeError }, 400);
        }

        await admin
          .from("nexus_company_integration_secrets")
          .update({
            status: "connected",
            last_tested_at: new Date().toISOString(),
            last_error: null,
            updated_at: new Date().toISOString(),
          })
          .eq("company_id", companyId)
          .eq("provider", provider);

        return reply({ success: true, provider, status: "connected", message: testResult.message });
      }
    }

    // ========================================================
    // 9. LISTAR INTEGRAÇÕES EXISTENTES
    // ========================================================

    if (action === "integrations_list") {
      if (!isOwner && !["company_admin", "admin"].includes(profile.role)) {
        return reply({ error: "Somente o administrador pode consultar integrações." }, 403);
      }

      const enabled = await checkIntegrationModule(admin, companyId);
      if (!isOwner && !enabled) {
        return reply({ error: "O módulo Integrações ainda não foi habilitado." }, 403);
      }

      const { data, error } = await admin
        .from("nexus_integrations")
        .select("id,provider,direction,module_id,status,display_name,last_tested_at,last_sync_at,last_error,updated_at")
        .eq("company_id", companyId)
        .order("updated_at", { ascending: false });

      if (error) throw new Error("Falha ao consultar integrações.");

      const entitlements = await admin
        .from("nexus_company_integration_entitlements")
        .select("provider,enabled")
        .eq("company_id", companyId);

      if (entitlements.error) throw new Error("Falha ao consultar habilitações de integração.");

      return reply({
        integrations: data || [],
        providers: INTEGRATION_PROVIDERS.map((provider) => ({
          provider,
          enabled: (entitlements.data || []).some(
            (item: any) => item.provider === provider && item.enabled === true,
          ),
        })),
      });
    }

    // ========================================================
    // 10. CARREGAR BANCO DA EMPRESA
    // ========================================================

    const { data: connection, error: connectionError } = await admin
      .from("nexus_company_connections")
      .select("project_url,secret_ciphertext")
      .eq("company_id", companyId)
      .maybeSingle();

    if (connectionError) throw connectionError;
    if (!connection) {
      return reply({ error: "O banco desta empresa ainda não está conectado no painel Owner." }, 404);
    }

    const remoteUrl = normalizeProjectUrl(connection.project_url);
    const remoteSecret = await decryptSecret(connection.secret_ciphertext);
    const tenant = createTenantClient(remoteUrl, remoteSecret);

    // ========================================================
    // 11. VÍNCULO OPERACIONAL
    // ========================================================

    let remoteEmployeeId: string | null = null;

    if (!isOwner) {
      const { data: mapped, error: mapError } = await admin
        .from("nexus_company_user_map")
        .select("remote_user_id")
        .eq("company_id", companyId)
        .eq("nexus_user_id", authData.user.id)
        .maybeSingle();

      if (mapError) throw new Error("Falha ao consultar vínculo do usuário.");

      remoteEmployeeId = mapped?.remote_user_id || null;

      if (!remoteEmployeeId || !UUID_RE.test(remoteEmployeeId)) {
        return reply({
          error:
            "Seu usuário ainda não está vinculado ao perfil operacional da empresa. Peça ao administrador para sincronizar os usuários no NEXUS.",
        }, 403);
      }
    }

    // ========================================================
    // 12. PERMISSÕES DOS MÓDULOS
    // ========================================================

    const { data: entitlementRows, error: entitlementError } = await admin
      .from("company_modules")
      .select("module_id,enabled")
      .eq("company_id", companyId);

    if (entitlementError) throw entitlementError;

    const enabledModules = new Set(
      (entitlementRows || [])
        .filter((row: any) => row.enabled === true)
        .map((row: any) => row.module_id),
    );

    function moduleEnabled(module: string): boolean {
      return isOwner || enabledModules.has(module);
    }

    function hasModuleAccess(module: string): boolean {
      return moduleEnabled(module) && canUseModule(profile.role, module, isOwner);
    }

    // ========================================================
    // 13. LANÇAMENTOS - AUTORIZAÇÃO
    // ========================================================

    if (action.startsWith("entries_")) {
      let hasRequiredModule = false;

      if (action === "entries_list") {
        if (isOwner) {
          hasRequiredModule = true;
        } else if (profile.role === "engenharia") {
          hasRequiredModule = moduleEnabled("reports");
        } else if (profile.role === "ferramentaria") {
          hasRequiredModule = moduleEnabled("tooling") || moduleEnabled("reports");
        } else if (profile.role === "qualidade") {
          hasRequiredModule = moduleEnabled("quality");
        } else if (["company_admin", "admin"].includes(profile.role)) {
          hasRequiredModule = ["production", "reports", "tooling", "quality"].some((id) => moduleEnabled(id));
        } else {
          hasRequiredModule = ["producao", "employee"].includes(profile.role) && moduleEnabled("production");
        }
      } else {
        hasRequiredModule = isOwner ||
          (["company_admin", "admin", "producao", "employee"].includes(profile.role) && moduleEnabled("production"));
      }

      if (!hasRequiredModule) {
        return reply({
          error: "Seu perfil não tem acesso a esta consulta ou o módulo necessário não está habilitado.",
        }, 403);
      }
    }

    // ========================================================
    // 14. SUGESTÕES DE CÓDIGOS PARA AUTOCOMPLETE
    // ========================================================

    if (action === "module_suggestions") {
      const suggestionType = safeText(body.suggestion_type || "all", 30);
      if (!["parts", "tooling", "maintenance", "all"].includes(suggestionType)) {
        return reply({ error: "Tipo de sugestão inválido." }, 400);
      }

      const queryText = safeText(body.search, 100);
      if (queryText.length < 2) return reply({ suggestions: [] });

      const accessible =
        isOwner ||
        ["company_admin", "admin"].includes(profile.role) ||
        hasModuleAccess("logistics") ||
        hasModuleAccess("production") ||
        hasModuleAccess("tooling") ||
        hasModuleAccess("maintenance");

      if (!accessible) {
        return reply({ error: "Seu perfil não possui permissão para consultar códigos." }, 403);
      }

      const suggestions = await getModuleSuggestions(tenant, companyId, queryText, suggestionType);
      return reply({ suggestions, total: suggestions.length });
    }

    // ========================================================
    // 15. MOVIMENTAÇÃO DE ESTOQUE
    // ========================================================

    if (action === "logistics_movement") {
      if (!hasModuleAccess("logistics")) {
        return reply({ error: "Seu perfil não tem acesso ao módulo Logística ou ele não está habilitado." }, 403);
      }

      const movementType = safeText(body.movement_type, 50);
      const quantity = Number(body.quantity);
      const countedStock =
        body.counted_stock === undefined || body.counted_stock === null || body.counted_stock === ""
          ? null
          : Number(body.counted_stock);
      const itemId = safeText(body.item_id, 50);

      if (!UUID_RE.test(itemId)) return reply({ error: "Selecione um material válido." }, 400);
      if (!["receipt", "issue", "transfer", "adjustment", "return"].includes(movementType)) {
        return reply({ error: "Tipo de movimentação inválido." }, 400);
      }
      if (
        movementType === "adjustment"
          ? countedStock === null || !Number.isFinite(countedStock) || countedStock < 0
          : !Number.isFinite(quantity) || quantity <= 0
      ) {
        return reply({ error: "Informe uma quantidade válida." }, 400);
      }

      const { data, error } = await tenant.rpc("nexus_logistics_apply_movement", {
        p_item_id: itemId,
        p_movement_type: movementType,
        p_quantity: Number.isFinite(quantity) ? quantity : 0,
        p_from_location: safeText(body.origin || body.from_location, 255),
        p_to_location: safeText(body.destination || body.to_location, 255),
        p_reference_code: safeText(body.document_number || body.reference_code, 255),
        p_reason: safeText(body.notes || body.reason, 2000),
        p_performed_by: remoteEmployeeId,
        p_counted_stock: countedStock,
      });

      if (error) {
        console.error("NEXUS logistics movement:", error);
        await logFailure(admin, {
          company_id: companyId, action, user_id: userIdForLog,
          message: error.message, details: error.details || error.code || "",
        });
        throw new Error(`Falha ao registrar movimentação de estoque: ${error.message}`);
      }

      return reply({ success: true, result: data });
    }

    // ========================================================
    // 16. MÓDULOS DISPONÍVEIS
    // ========================================================

    if (action === "module_entitlements") {
      const modules = [
        "production", "quality", "engineering", "tooling",
        "logistics", "maintenance", "training", "reports",
        "integrations",
      ];
      return reply({ modules: modules.filter((module) => hasModuleAccess(module)) });
    }

    // ========================================================
    // 17. OPERAÇÕES DOS MÓDULOS
    // ========================================================

    if (["module_list", "module_save", "module_delete"].includes(action)) {
      const moduleId = safeText(body.module, 100);
      if (!MODULE_KEYS[moduleId]) return reply({ error: "Módulo inválido." }, 400);
      if (!hasModuleAccess(moduleId)) {
        return reply({ error: "Este módulo não está habilitado para seu perfil ou empresa." }, 403);
      }

      const key = safeText(body.resource || MODULE_KEYS[moduleId][0], 100);
      if (!MODULE_KEYS[moduleId].includes(key) || !MODULE_TABLES[key]) {
        return reply({ error: "Área do módulo inválida." }, 400);
      }

      const spec = MODULE_TABLES[key];

      if (action === "module_list") {
        let query = tenant
          .from(spec.table)
          .select("*")
          .eq("company_id", companyId)
          .order(spec.orderColumn, { ascending: false });

        const search = safeText(body.search, 80);
        if (search && spec.searchField) query = query.ilike(spec.searchField, `%${search}%`);
        if (key === "quality" && body.customer_complaints === true) query = query.eq("source", "customer");

        const rows = await fetchAllRows(query, spec.table);
        return reply({ rows, total: rows.length });
      }

      if (action === "module_save" || action === "module_delete") {
        const podeEscrever = isOwner ||
          ["company_admin", "admin"].includes(profile.role) ||
          canUseModule(profile.role, moduleId, isOwner);

        if (!podeEscrever) {
          return reply({ error: "Seu perfil não tem permissão para gravar neste módulo." }, 403);
        }
      }

      if (action === "module_save") {
        if (key === "logistics_movements") {
          return reply({
            error: "Registre movimentações pela opção Entrada, Saída ou Inventário para manter saldo e histórico sincronizados.",
          }, 400);
        }

        const payloadIn = isObject(body.record) ? body.record : {};

        // Compatibilidade com formulários antigos da Ferramentaria.
        // O banco atual utiliza note_code/problem_description/completed_at
        // e relacionamentos UUID para ativo e responsáveis.
        if (key === "tooling_notes") {
          if (payloadIn.note_code === undefined && payloadIn.note_number !== undefined) {
            payloadIn.note_code = payloadIn.note_number;
          }
          if (payloadIn.problem_description === undefined && payloadIn.description !== undefined) {
            payloadIn.problem_description = payloadIn.description;
          }
          if (payloadIn.completed_at === undefined && payloadIn.closed_at !== undefined) {
            payloadIn.completed_at = payloadIn.closed_at;
          }

          // Campos antigos eram matrículas/texto. Só aceite como UUID quando
          // o formulário já enviar um UUID válido; não tente gravar matrícula
          // em colunas UUID.
          if (payloadIn.opened_by !== undefined && !UUID_RE.test(safeText(payloadIn.opened_by, 50))) {
            delete payloadIn.opened_by;
          }
          if (payloadIn.responsible_id !== undefined && !UUID_RE.test(safeText(payloadIn.responsible_id, 50))) {
            delete payloadIn.responsible_id;
          }

          const assetRef = safeText(payloadIn.asset_id, 200);
          if (assetRef && !UUID_RE.test(assetRef)) {
            const byCode = await tenant
              .from("nexus_tooling_assets")
              .select("id")
              .eq("company_id", companyId)
              .eq("asset_code", assetRef)
              .maybeSingle();
            if (byCode.error) throw byCode.error;

            let asset = byCode.data;
            if (!asset) {
              const byName = await tenant
                .from("nexus_tooling_assets")
                .select("id")
                .eq("company_id", companyId)
                .eq("name", assetRef)
                .maybeSingle();
              if (byName.error) throw byName.error;
              asset = byName.data;
            }
            if (!asset?.id) {
              const prior = safeText(payloadIn.problem_description, 4000);
              payloadIn.problem_description = [prior, `Ativo/ferramenta informado: ${assetRef}`]
                .filter(Boolean).join("\\n");
              delete payloadIn.asset_id;
            } else {
              payloadIn.asset_id = asset.id;
            }
          }

          const legacyPeople: string[] = [];
          if (payloadIn.requester !== undefined && payloadIn.opened_by === undefined) {
            const requester = safeText(payloadIn.requester, 120);
            if (requester && !UUID_RE.test(requester)) legacyPeople.push(`Solicitante informado: ${requester}`);
          }
          if (payloadIn.responsible !== undefined && payloadIn.responsible_id === undefined) {
            const responsible = safeText(payloadIn.responsible, 120);
            if (responsible && !UUID_RE.test(responsible)) legacyPeople.push(`Responsável informado: ${responsible}`);
          }
          if (legacyPeople.length) {
            const prior = safeText(payloadIn.problem_description, 4000);
            payloadIn.problem_description = [prior, ...legacyPeople].filter(Boolean).join("\\n");
          }
        }

        const payload: Record<string, unknown> = {};

        for (const field of spec.fields) {
          if (Object.prototype.hasOwnProperty.call(payloadIn, field)) {
            payload[field] = payloadIn[field] === "" ? null : payloadIn[field];
          }
        }

        if (key === "quality" && payload.source === "customer") {
          payload.source = "customer";
        }

        if (!Object.keys(payload).length) {
          return reply({ error: "Nenhum campo válido foi enviado." }, 400);
        }

        const incomingId = safeText(body.id, 50);
        if (!incomingId) {
          const missing = (REQUIRED_FIELDS[key] || []).filter(
            (field) => payload[field] === undefined || payload[field] === null ||
              String(payload[field]).trim() === "",
          );
          if (missing.length) {
            return reply({
              error: "Preencha os campos obrigatórios: " +
                missing.map((field) => SCI_FIELD_LABELS[field] || field).join(", ") + ".",
            }, 400);
          }
        }

        const id = safeText(body.id, 50);
        if (key === "logistics" && id && Object.prototype.hasOwnProperty.call(payload, "current_stock")) {
          return reply({ error: "Para alterar o saldo, utilize Inventário ou Movimentações." }, 400);
        }

        const generatedCodeFields: Record<string, string[]> = {
          quality: ["ncr_code"],
          quality_inspections: ["inspection_code"],
          tooling_notes: ["note_code"],
          tooling_plans: ["plan_code"],
          maintenance_plans: ["plan_code"],
        };

        for (const field of generatedCodeFields[key] || []) {
          if (!id && !safeText(payload[field], 100)) {
            delete payload[field];
          }
        }

        payload.company_id = companyId;

        let result;
        if (id) {
          if (!UUID_RE.test(id)) return reply({ error: "Identificador de registro inválido." }, 400);
          result = await tenant
            .from(spec.table)
            .update(payload)
            .eq("id", id)
            .eq("company_id", companyId)
            .select("*")
            .maybeSingle();
        } else {
          result = await tenant
            .from(spec.table)
            .insert(payload)
            .select("*")
            .single();
        }

        if (result.error) throw new Error(`Falha ao salvar em ${spec.table}: ${result.error.message}`);
        if (!result.data) return reply({ error: "Registro não encontrado ou fora da empresa selecionada." }, 404);

        if (key === "quality" && payload.source === "customer" && !incomingId && result.data?.id) {
          const { error: planoError } = await tenant
            .from(MODULE_TABLES.quality_actions.table)
            .insert({
              nonconformity_id: result.data.id,
              action_type: "corrective",
              description: "Plano de ação — reclamação do cliente",
              status: "pending",
              company_id: companyId,
            });
          if (planoError) {
            return reply({
              success: true,
              row: result.data,
              warning: "Não conformidade salva, mas o plano de ação automático não foi criado: " + planoError.message,
            });
          }
        }

        return reply({ success: true, row: result.data });
      }

      if (action === "module_delete") {
        if (key === "logistics_movements") {
          return reply({ error: "O histórico de movimentações não pode ser apagado por esta tela." }, 403);
        }

        const id = safeText(body.id, 50);
        if (!UUID_RE.test(id)) return reply({ error: "Informe um registro válido." }, 400);

        const { data, error } = await tenant
          .from(spec.table)
          .delete()
          .eq("id", id)
          .eq("company_id", companyId)
          .select("id")
          .maybeSingle();

        if (error) throw new Error(`Falha ao excluir em ${spec.table}: ${error.message}`);
        return reply({ success: !!data });
      }
    }

    // ========================================================
    // 18. LISTAR LANÇAMENTOS
    // ========================================================

    if (action === "entries_list") {
      const filters = isObject(body.filters) ? body.filters : {};
      let query = tenant
        .from("production_entries")
        .select("*")
        .order("production_date", { ascending: false })
        .order("created_at", { ascending: false });

      if (filters.date) query = query.eq("production_date", safeText(filters.date, 30));
      if (filters.from) query = query.gte("production_date", safeText(filters.from, 30));
      if (filters.to) query = query.lte("production_date", safeText(filters.to, 30));
      if (filters.activity) query = query.eq("activity", safeText(filters.activity, 200));
      if (filters.shift) query = query.eq("shift", safeText(filters.shift, 100));

      const entries = await fetchAllRows(query, "production_entries");

      let employees: unknown[] = [];
      const { data: employeeData, error: employeeError } = await tenant
        .from("profiles")
        .select("id,full_name,role,active")
        .limit(5000);
      if (!employeeError) employees = employeeData || [];

      return reply({ entries, employees });
    }

    // ========================================================
    // 19. CONSULTAR UM LANÇAMENTO
    // ========================================================

    if (action === "entries_get") {
      const id = safeText(body.id, 50);
      if (!UUID_RE.test(id)) return reply({ error: "Informe o lançamento." }, 400);

      const { data, error } = await tenant
        .from("production_entries")
        .select("*")
        .eq("id", id)
        .eq("company_id", companyId)
        .maybeSingle();

      if (error) throw error;
      return reply({ entry: data });
    }

    // ========================================================
    // 20. INSERIR LANÇAMENTO
    // ========================================================

    if (action === "entries_insert") {
      if (!["company_admin", "admin", "producao", "employee"].includes(profile.role)) {
        return reply({ error: "Seu perfil não pode realizar lançamentos de produção." }, 403);
      }
      if (!isObject(body.entry)) return reply({ error: "Dados do lançamento não informados." }, 400);

      const entry: Record<string, unknown> = {};
      for (const field of ENTRY_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body.entry, field)) {
          entry[field] = body.entry[field];
        }
      }
      if (!safeText(entry.piece_code, 160).trim()) return reply({ error: "Informe o código da peça." }, 400);
      if (!Number.isFinite(Number(entry.quantity)) || Number(entry.quantity) <= 0) {
        return reply({ error: "Informe uma quantidade válida." }, 400);
      }
      entry.employee_id = remoteEmployeeId;
      entry.company_id = companyId;

      const { data, error } = await tenant
        .from("production_entries")
        .insert(entry)
        .select("*")
        .single();

      if (error) throw error;
      return reply({ success: true, entry: data });
    }

    // ========================================================
    // 21. ATUALIZAR LANÇAMENTO
    // ========================================================

    if (action === "entries_update") {
      if (!["company_admin", "admin"].includes(profile.role)) {
        return reply({ error: "Somente o administrador da empresa pode editar lançamentos." }, 403);
      }
      const id = safeText(body.id, 50);
      if (!UUID_RE.test(id) || !isObject(body.entry)) {
        return reply({ error: "Informe o lançamento e os dados para atualização." }, 400);
      }

      const entry: Record<string, unknown> = {};
      for (const field of ENTRY_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body.entry, field)) {
          entry[field] = body.entry[field];
        }
      }
      if (!Object.keys(entry).length) return reply({ error: "Nenhum campo válido para atualizar." }, 400);
      if ("piece_code" in entry && !safeText(entry.piece_code, 160).trim()) {
        return reply({ error: "Informe o código da peça." }, 400);
      }
      if ("quantity" in entry && !(Number.isFinite(Number(entry.quantity)) && Number(entry.quantity) > 0)) {
        return reply({ error: "Informe uma quantidade válida." }, 400);
      }

      const { data, error } = await tenant
        .from("production_entries")
        .update(entry)
        .eq("id", id)
        .eq("company_id", companyId)
        .select("id")
        .maybeSingle();

      if (error) throw error;
      return reply({ success: !!data });
    }

    // ========================================================
    // 22. EXCLUIR LANÇAMENTO
    // ========================================================

    if (action === "entries_delete") {
      if (!["company_admin", "admin"].includes(profile.role)) {
        return reply({ error: "Somente o administrador da empresa pode excluir lançamentos." }, 403);
      }
      const id = safeText(body.id, 50);
      if (!UUID_RE.test(id)) return reply({ error: "Informe o lançamento que deseja excluir." }, 400);

      const { data, error } = await tenant
        .from("production_entries")
        .delete()
        .eq("id", id)
        .eq("company_id", companyId)
        .select("id")
        .maybeSingle();

      if (error) throw error;
      return reply({ success: !!data });
    }

    return reply({ error: "Ação não reconhecida." }, 400);
  } catch (error) {
    console.error("NEXUS COMPANY CONNECTIONS:", error);

    const message = error instanceof Error
      ? error.message
      : "Erro interno ao processar a solicitação.";

    await logFailure(admin, {
      company_id: companyIdForLog,
      action: actionName,
      message,
      user_id: userIdForLog,
      details: error instanceof Error ? (error.stack || "").slice(0, 4000) : String(error),
    });

    return reply({ error: message }, 500);
  }
});
