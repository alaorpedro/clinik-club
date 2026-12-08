import * as React from "react";
import { render } from "react-email";
import { createFileRoute } from "@tanstack/react-router";
import { createClient } from "@supabase/supabase-js";
import { BoletoRenewalEmail } from "@/lib/email-templates/boleto-renewal";
import { createStripeClient, type StripeEnv, verifyWebhook } from "@/lib/stripe.server";
import { provisionWhatsappAlert } from "@/lib/whatsapp-alerts.functions";

const PLAN_MAP: Record<string, string> = {
  starter_monthly: "starter",
  starter_yearly: "starter",
  pro_monthly: "pro",
  pro_yearly: "pro",
  agency_monthly: "agency",
  agency_yearly: "agency",
};

let _supabase: any = null;
function getSupabase(): any {
  if (!_supabase) {
    _supabase = createClient(
      process.env.SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _supabase;
}

function requireOk(error: any, label: string) {
  if (error) {
    console.error(`[webhook] ${label} failed:`, error);
    throw new Error(`${label}: ${error.message ?? "db error"}`);
  }
}

async function getCustomerEmail(subscription: any, env: StripeEnv): Promise<string | null> {
  const metadataEmail = subscription.metadata?.customerEmail;
  if (typeof metadataEmail === "string" && metadataEmail.includes("@")) return metadataEmail;

  const customer = subscription.customer;
  if (customer && typeof customer === "object") {
    return typeof customer.email === "string" ? customer.email : null;
  }
  if (typeof customer !== "string") return null;

  try {
    const stripe = createStripeClient(env);
    const found = await stripe.customers.retrieve(customer);
    if (!found.deleted && typeof found.email === "string") return found.email;
  } catch (error) {
    console.warn("[webhook] customer email lookup failed", error);
  }
  return null;
}

// Só a PRIMEIRA fatura de uma assinatura de boleto segura o acesso: enquanto o boleto
// inicial não compensa, a conta fica "incomplete". Na RENOVAÇÃO (billing_reason
// subscription_cycle) a fatura nova nasce em aberto por definição — tratar isso como
// "não pago" zerava o período e bloqueava o funil de quem estava em dia (Oral Sin Betim,
// 14/11/2026). Na renovação vale o status do próprio Stripe: past_due com período até o
// fim do ciclo = carência, e o funil segue funcionando (isActiveSubscription).
function boletoGateAllows(invoice: { status?: string | null; paid?: boolean; billing_reason?: string | null } | null): boolean {
  if (!invoice) return false;
  if (invoice.billing_reason && invoice.billing_reason !== "subscription_create") return true;
  return invoice.status === "paid" || invoice.paid === true;
}

async function isBoletoInitialInvoicePaid(subscription: any, env: StripeEnv): Promise<boolean> {
  if (subscription.metadata?.paymentMethod !== "boleto") return true;
  const invoiceRef = subscription.latest_invoice;
  if (!invoiceRef) return false;
  if (typeof invoiceRef === "object" && invoiceRef.billing_reason) return boletoGateAllows(invoiceRef);
  try {
    const stripe = createStripeClient(env);
    const id = typeof invoiceRef === "object" ? invoiceRef.id : invoiceRef;
    const invoice = await stripe.invoices.retrieve(id);
    return boletoGateAllows(invoice as any);
  } catch (error) {
    console.warn("[webhook] boleto invoice lookup failed", error);
    return false;
  }
}

const PLAN_NAMES: Record<string, string> = { starter: "Starter", pro: "Pro", agency: "Agency" };
const EMAIL_SITE_NAME = "Clinik.Club";
const EMAIL_SENDER_DOMAIN = "mail.clinik.club";

function formatBRL(cents: number): string {
  return (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function formatDueDate(unixSeconds: number | null | undefined): string | null {
  if (!unixSeconds) return null;
  return new Date(unixSeconds * 1000).toLocaleDateString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

// O Stripe gera o boleto de renovação sozinho, mas não manda pra ninguém (o endpoint
// do webhook nem recebe invoice.payment_action_required). Quando a assinatura de boleto
// vira past_due por causa da fatura do novo ciclo, mandamos o boleto por e-mail — uma
// vez por fatura (message_id fixo por fatura no email_send_log).
async function sendBoletoRenewalEmail(subscription: any, env: StripeEnv, priceId: string | undefined) {
  if (subscription.metadata?.paymentMethod !== "boleto") return;
  if (subscription.status !== "past_due") return;
  const invoiceRef = subscription.latest_invoice;
  const invoiceId = typeof invoiceRef === "object" ? invoiceRef?.id : invoiceRef;
  if (!invoiceId) return;

  const stripe = createStripeClient(env);
  const invoice: any = await stripe.invoices.retrieve(invoiceId);
  if (invoice.billing_reason !== "subscription_cycle" || invoice.status !== "open") return;
  if (!invoice.hosted_invoice_url) return;
  const to: string | null = invoice.customer_email ?? (await getCustomerEmail(subscription, env));
  if (!to) return;

  const supabase = getSupabase();
  const messageId = `boleto-renewal-${invoice.id}`;
  const { data: already, error: logErr } = await supabase
    .from("email_send_log")
    .select("id")
    .eq("message_id", messageId)
    .limit(1);
  requireOk(logErr, "email_send_log.select(boleto)");
  if (already && already.length > 0) return;

  // Linha digitável e vencimento vêm do PaymentIntent da fatura (se o boleto já saiu).
  let boletoNumber: string | null = null;
  let expiresAt: number | null = null;
  try {
    const payments: any = await (stripe as any).invoicePayments.list({
      invoice: invoice.id,
      expand: ["data.payment.payment_intent"],
    });
    for (const p of payments?.data ?? []) {
      const details = p?.payment?.payment_intent?.next_action?.boleto_display_details;
      if (details) {
        boletoNumber = details.number ?? null;
        expiresAt = details.expires_at ?? null;
        break;
      }
    }
  } catch (error) {
    console.warn("[webhook] boleto details lookup failed", error);
  }

  const planName = PLAN_NAMES[PLAN_MAP[priceId ?? ""] ?? ""] ?? "atual";
  const element = React.createElement(BoletoRenewalEmail, {
    siteName: EMAIL_SITE_NAME,
    customerName: invoice.customer_name ?? null,
    planName,
    amount: formatBRL(invoice.amount_due ?? 0),
    dueDate: formatDueDate(expiresAt),
    invoiceUrl: invoice.hosted_invoice_url,
    boletoNumber,
  });
  const html = await render(element);
  const text = await render(element, { plainText: true });

  const { error: pendingErr } = await supabase.from("email_send_log").insert({
    message_id: messageId,
    template_name: "boleto_renewal",
    recipient_email: to,
    status: "pending",
    metadata: { invoice_id: invoice.id, subscription_id: subscription.id },
  });
  requireOk(pendingErr, "email_send_log.insert(boleto)");

  const { error: enqueueErr } = await supabase.rpc("enqueue_email", {
    queue_name: "transactional_emails",
    payload: {
      message_id: messageId,
      to,
      from: `${EMAIL_SITE_NAME} <noreply@${EMAIL_SENDER_DOMAIN}>`,
      sender_domain: EMAIL_SENDER_DOMAIN,
      subject: `Boleto da renovação do seu plano ${planName} — ${EMAIL_SITE_NAME}`,
      html,
      text,
      purpose: "transactional",
      label: "boleto_renewal",
      idempotency_key: messageId,
      queued_at: new Date().toISOString(),
    },
  });
  if (enqueueErr) {
    await supabase.from("email_send_log").insert({
      message_id: messageId,
      template_name: "boleto_renewal",
      recipient_email: to,
      status: "failed",
      error_message: "Failed to enqueue email",
    });
    throw new Error(`enqueue_email(boleto): ${enqueueErr.message}`);
  }
  console.log("[webhook] boleto renewal email queued", invoice.id);
}

// Per-funnel WhatsApp alerts add-on is a distinct entity from the account-wide plan tiers
// (starter/pro/agency/crm_addon), so it's handled separately and never touches profiles.plan.
async function handleWhatsappAlertsSubscription(subscription: any, env: StripeEnv, canceled: boolean) {
  const funnelId: string | null = subscription.metadata?.funnelId ?? null;
  if (!funnelId) {
    console.warn("[webhook] whatsapp alert subscription without funnelId metadata", subscription.id);
    return;
  }
  const supabase = getSupabase();

  if (canceled) {
    const { error } = await supabase.from("whatsapp_alerts").update({
      status: "canceled",
      stripe_subscription_id: subscription.id,
      updated_at: new Date().toISOString(),
    }).eq("funnel_id", funnelId);
    requireOk(error, "whatsapp_alerts.update(canceled)");
    return;
  }

  const invoicePaid = await isBoletoInitialInvoicePaid(subscription, env);

  // Stripe fires multiple events (subscription.created, subscription.updated, invoice.paid) for
  // the same "payment just completed" moment, often within milliseconds of each other. A prior
  // select-then-update here let two deliveries both read status='pending_payment' and both call
  // provisionWhatsappAlert, sending a duplicate group/participant request to the Evolution API —
  // which got rate-limited by WhatsApp and disconnected the shared instance entirely on 2026-07-04.
  // This UPDATE ... WHERE status='pending_payment' is an atomic claim: Postgres serializes concurrent
  // updates to the same row, so only one delivery's WHERE clause can still match, and only that one
  // proceeds to provision.
  if (invoicePaid && ["active", "trialing"].includes(subscription.status)) {
    const { data: claimed, error: claimErr } = await supabase
      .from("whatsapp_alerts")
      .update({
        status: "provisioning",
        stripe_subscription_id: subscription.id,
        updated_at: new Date().toISOString(),
      })
      .eq("funnel_id", funnelId)
      .eq("status", "pending_payment")
      .select("funnel_id")
      .maybeSingle();
    requireOk(claimErr, "whatsapp_alerts.claim");
    if (claimed) {
      await provisionWhatsappAlert(funnelId);
      return;
    }
  }

  const { error: updErr } = await supabase.from("whatsapp_alerts").update({
    stripe_subscription_id: subscription.id,
    updated_at: new Date().toISOString(),
  }).eq("funnel_id", funnelId);
  requireOk(updErr, "whatsapp_alerts.update(subscription_id)");
}

async function handleSubscriptionCreated(subscription: any, env: StripeEnv) {
  if (subscription.metadata?.funnelId) {
    await handleWhatsappAlertsSubscription(subscription, env, false);
    return;
  }
  const userId: string | null = subscription.metadata?.userId ?? null;
  const customerEmail = await getCustomerEmail(subscription, env);
  const item = subscription.items?.data?.[0];
  const priceId = item?.price?.lookup_key
    || item?.price?.metadata?.lovable_external_id
    || item?.price?.id;
  const productId = item?.price?.product;
  const periodStart = item?.current_period_start ?? subscription.current_period_start;
  const periodEnd = item?.current_period_end ?? subscription.current_period_end;
  const invoicePaid = await isBoletoInitialInvoicePaid(subscription, env);

  const supabase = getSupabase();
  const linkedUserId: string | null = userId;

  const { error: upsertErr } = await supabase.from("subscriptions").upsert(
    {
      user_id: linkedUserId,
      customer_email: customerEmail,
      stripe_subscription_id: subscription.id,
      stripe_customer_id: subscription.customer,
      product_id: productId,
      price_id: priceId,
      status: invoicePaid ? subscription.status : "incomplete",
      current_period_start: invoicePaid && periodStart ? new Date(periodStart * 1000).toISOString() : null,
      current_period_end: invoicePaid && periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      environment: env,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "stripe_subscription_id" }
  );
  requireOk(upsertErr, "subscriptions.upsert");

  const plan = PLAN_MAP[priceId] ?? "free";
  if (linkedUserId) {
    const { error } = await supabase.from("profiles").update({
      ...(invoicePaid && { plan }),
      subscription_status: invoicePaid ? subscription.status : "incomplete",
      stripe_customer_id: subscription.customer,
    }).eq("id", linkedUserId);
    requireOk(error, "profiles.update(created)");
  } else if (customerEmail) {
    console.warn("[webhook] subscription created without verified user metadata for email", customerEmail);
  }
}

async function handleSubscriptionUpdated(subscription: any, env: StripeEnv) {
  if (subscription.metadata?.funnelId) {
    await handleWhatsappAlertsSubscription(subscription, env, false);
    return;
  }
  const item = subscription.items?.data?.[0];
  const priceId = item?.price?.lookup_key
    || item?.price?.metadata?.lovable_external_id
    || item?.price?.id;
  const productId = item?.price?.product;
  const periodStart = item?.current_period_start ?? subscription.current_period_start;
  const periodEnd = item?.current_period_end ?? subscription.current_period_end;
  const invoicePaid = await isBoletoInitialInvoicePaid(subscription, env);

  const supabase = getSupabase();
  const { error: updErr } = await supabase.from("subscriptions").update({
    status: invoicePaid ? subscription.status : "incomplete",
    product_id: productId,
    price_id: priceId,
    current_period_start: invoicePaid && periodStart ? new Date(periodStart * 1000).toISOString() : null,
    current_period_end: invoicePaid && periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    cancel_at_period_end: subscription.cancel_at_period_end || false,
    updated_at: new Date().toISOString(),
  }).eq("stripe_subscription_id", subscription.id).eq("environment", env);
  requireOk(updErr, "subscriptions.update");

  const userId = subscription.metadata?.userId;
  if (userId) {
    // A boleto subscription goes incomplete -> active via this exact event (Stripe doesn't
    // always follow up with invoice.paid for the plan tier itself), so plan must be kept in
    // sync here too — not just subscription_status — or paid customers get stuck showing "free".
    const plan = PLAN_MAP[priceId] ?? "free";
    const { error } = await supabase.from("profiles").update({
      ...(invoicePaid && { plan }),
      subscription_status: invoicePaid ? subscription.status : "incomplete",
    }).eq("id", userId);
    requireOk(error, "profiles.update(updated)");
  }

  // Nunca derrubar o webhook por causa do e-mail: o acesso já foi gravado acima.
  try {
    await sendBoletoRenewalEmail(subscription, env, priceId);
  } catch (error) {
    console.error("[webhook] boleto renewal email failed", error);
  }
}

async function handleInvoicePaid(invoice: any, env: StripeEnv) {
  const subscriptionId = typeof invoice.subscription === "string"
    ? invoice.subscription
    : invoice.subscription?.id;
  if (!subscriptionId) return;

  const stripe = createStripeClient(env);
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ["items.data.price"],
  });
  if (subscription.metadata?.funnelId) {
    await handleWhatsappAlertsSubscription(subscription, env, false);
    return;
  }
  const item = subscription.items?.data?.[0];
  const priceId = item?.price?.lookup_key
    || item?.price?.metadata?.lovable_external_id
    || item?.price?.id;
  const productId = typeof item?.price?.product === "string"
    ? item.price.product
    : item?.price?.product?.id;
  const periodStart = item?.current_period_start ?? (subscription as any).current_period_start;
  const periodEnd = item?.current_period_end ?? (subscription as any).current_period_end;
  const userId: string | null = subscription.metadata?.userId ?? null;
  const customerEmail = await getCustomerEmail(subscription, env);

  const supabase = getSupabase();
  const { error: upsertErr } = await supabase.from("subscriptions").upsert(
    {
      user_id: userId,
      customer_email: customerEmail,
      stripe_subscription_id: subscription.id,
      stripe_customer_id: subscription.customer,
      product_id: productId,
      price_id: priceId,
      status: subscription.status,
      current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : null,
      current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
      cancel_at_period_end: subscription.cancel_at_period_end || false,
      environment: env,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "stripe_subscription_id" }
  );
  requireOk(upsertErr, "subscriptions.upsert(invoice.paid)");

  const plan = PLAN_MAP[priceId] ?? "free";
  if (userId) {
    const { error } = await supabase.from("profiles").update({
      plan,
      subscription_status: subscription.status,
      stripe_customer_id: subscription.customer,
    }).eq("id", userId);
    requireOk(error, "profiles.update(invoice.paid)");
  }
}

async function handleSubscriptionDeleted(subscription: any, env: StripeEnv) {
  if (subscription.metadata?.funnelId) {
    await handleWhatsappAlertsSubscription(subscription, env, true);
    return;
  }
  const supabase = getSupabase();
  const { error: delErr } = await supabase.from("subscriptions").update({
    status: "canceled",
    updated_at: new Date().toISOString(),
  }).eq("stripe_subscription_id", subscription.id).eq("environment", env);
  requireOk(delErr, "subscriptions.update(canceled)");

  const userId = subscription.metadata?.userId;
  if (userId) {
    const { error } = await supabase.from("profiles").update({
      plan: "free",
      subscription_status: "canceled",
    }).eq("id", userId);
    requireOk(error, "profiles.update(deleted)");
  }
}

async function handleWebhook(req: Request, env: StripeEnv) {
  const event = await verifyWebhook(req, env);
  const supabase = getSupabase();
  const eventId = (event as any).id as string | undefined;
  if (eventId) {
    const { error: idemErr } = await supabase
      .from("processed_webhook_events")
      .insert({ event_id: eventId, source: "stripe" });
    if (idemErr) {
      // Unique violation → already processed, exit early.
      if ((idemErr as any).code === "23505") {
        console.log("[webhook] duplicate event, skipping", eventId);
        return;
      }
      console.error("[webhook] idempotency insert error", idemErr);
    }
  }
  switch (event.type) {
    case "customer.subscription.created":
      await handleSubscriptionCreated(event.data.object, env);
      break;
    case "customer.subscription.updated":
      await handleSubscriptionUpdated(event.data.object, env);
      break;
    case "customer.subscription.deleted":
      await handleSubscriptionDeleted(event.data.object, env);
      break;
    case "invoice.paid":
    case "invoice.payment_succeeded":
      await handleInvoicePaid(event.data.object, env);
      break;
    default:
      console.log("Unhandled event:", event.type);
  }
}

export const Route = createFileRoute("/api/public/payments/webhook")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const rawEnv = new URL(request.url).searchParams.get("env");
        if (rawEnv !== "sandbox" && rawEnv !== "live") {
          return Response.json({ received: true, ignored: "invalid env" });
        }
        try {
          await handleWebhook(request, rawEnv);
          return Response.json({ received: true });
        } catch (e) {
          console.error("Webhook error:", e);
          return new Response("Webhook error", { status: 400 });
        }
      },
    },
  },
});
