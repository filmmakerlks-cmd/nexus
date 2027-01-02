
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return response({ error: "Método não permitido." }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const publishableKey = Deno.env.get("PUBLISHABLE_KEY");
    const secretKey = Deno.env.get("SECRET_KEY");

    if (!supabaseUrl || !publishableKey || !secretKey) {
      return response({
        error: "Configuração da Edge Function incompleta.",
      }, 500);
    }

    const authorization = req.headers.get("Authorization");

    if (!authorization?.startsWith("Bearer ")) {
      return response({
        error: "Sessão não encontrada.",
      }, 401);
    }

    const token = authorization.slice(7).trim();

    const authClient = createClient(
      supabaseUrl,
      publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    const {
      data: { user },
      error: authError,
    } = await authClient.auth.getUser(token);

    if (authError || !user) {
      return response({
        error: "Sessão inválida. Entre novamente.",
      }, 401);
    }

    const adminClient = createClient(
      supabaseUrl,
      secretKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    // Verifica se quem está editando é administrador ativo.
    const { data: profile, error: profileError } =
      await adminClient
        .from("profiles")
        .select("id, role, active")
        .eq("id", user.id)
        .maybeSingle();

    if (profileError) {
      console.error("Erro ao consultar administrador:", profileError);
      return response({
        error: "Erro ao verificar administrador.",
        details: profileError.message,
      }, 500);
    }

    if (
      !profile ||
      profile.role !== "admin" ||
      profile.active !== true
    ) {
      return response({
        error: "Somente administradores ativos podem editar usuários.",
      }, 403);
    }

    const body = await req.json();

    const targetId = String(body.id ?? "").trim();
    const full_name = String(body.full_name ?? "").trim();
    const email = String(body.email ?? "").trim().toLowerCase();
    const role = String(body.role ?? "").trim();
    const active = body.active;
    const password = String(body.password ?? "");

    if (!targetId) {
      return response({ error: "ID do usuário não informado." }, 400);
    }

    if (!full_name || full_name.length > 120) {
      return response({ error: "Nome inválido." }, 400);
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response({ error: "E-mail inválido." }, 400);
    }

    const allowedRoles = [
      "admin",
      "employee",
      "producao",
      "ferramentaria",
      "qualidade",
      "engenharia",
    ];

    if (!allowedRoles.includes(role)) {
      return response({ error: "Perfil inválido." }, 400);
    }

    if (typeof active !== "boolean") {
      return response({ error: "Status inválido." }, 400);
    }

    if (password && password.length < 8) {
      return response({
        error: "A senha deve ter pelo menos 8 caracteres.",
      }, 400);
    }

    // Impede que o administrador desative ou rebaixe a própria conta.
    if (targetId === user.id && (role !== "admin" || !active)) {
      return response({
        error: "Não é permitido desativar ou remover seu próprio acesso de administrador.",
      }, 400);
    }

    // Confere se o usuário existe.
    const { data: targetProfile, error: targetError } =
      await adminClient
        .from("profiles")
        .select("id")
        .eq("id", targetId)
        .maybeSingle();

    if (targetError || !targetProfile) {
      return response({
        error: "Usuário não encontrado.",
      }, 404);
    }

    // Atualiza os dados de autenticação.
    const authUpdates: {
      email: string;
      user_metadata: { full_name: string };
      password?: string;
    } = {
      email,
      user_metadata: { full_name },
    };

    if (password) {
      authUpdates.password = password;
    }

    const { error: authUpdateError } =
      await adminClient.auth.admin.updateUserById(
        targetId,
        authUpdates,
      );

    if (authUpdateError) {
      return response({
        error: "Erro ao atualizar conta de autenticação.",
        details: authUpdateError.message,
      }, 400);
    }

    // Atualiza o perfil.
    const { error: updateError } =
      await adminClient
        .from("profiles")
        .update({
          full_name,
          role,
          active,
        })
        .eq("id", targetId);

    if (updateError) {
      return response({
        error: "Erro ao atualizar perfil.",
        details: updateError.message,
      }, 400);
    }

    return response({
      success: true,
      message: "Usuário atualizado com sucesso!",
      user: {
        id: targetId,
        full_name,
        email,
        role,
        active,
      },
    });

  } catch (error) {
    console.error("Erro inesperado:", error);

    return response({
      error: "Erro interno ao atualizar usuário.",
      details: error instanceof Error
        ? error.message
        : String(error),
    }, 500);
  }
});
