-- 2026-12-05 — Ventana de 24 h de WhatsApp y notificaciones push de respaldo.
-- Aplicar ANTES de desplegar.
--
-- profiles:
--   whatsapp_ultimo_entrante_at  último mensaje que el usuario le mandó al bot (abre la ventana)
--   whatsapp_ventana_aviso_at    último "Responde cualquier cosa…" (máximo uno por día)
--   push_siempre                 recibir push además de WhatsApp, no solo cuando falle
-- whatsapp_alerts.push_at: cuándo salió por push (reclamo: nunca dos por el mismo aviso).
-- push_suscripciones: un aparato (navegador) por fila. Solo el backend la usa.

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS whatsapp_ultimo_entrante_at timestamptz,
  ADD COLUMN IF NOT EXISTS whatsapp_ventana_aviso_at timestamptz,
  ADD COLUMN IF NOT EXISTS push_siempre boolean NOT NULL DEFAULT false;

ALTER TABLE public.whatsapp_alerts ADD COLUMN IF NOT EXISTS push_at timestamptz;

CREATE TABLE IF NOT EXISTS public.push_suscripciones (
  id           bigserial PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  endpoint     text NOT NULL UNIQUE,
  p256dh       text NOT NULL,
  auth         text NOT NULL,
  agente       text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  ultimo_ok_at timestamptz
);
CREATE INDEX IF NOT EXISTS push_suscripciones_user_idx ON public.push_suscripciones (user_id);
ALTER TABLE public.push_suscripciones ENABLE ROW LEVEL SECURITY;

-- La ventana de hoy, desde lo que ya escribieron.
UPDATE public.profiles p SET whatsapp_ultimo_entrante_at = c.ultimo
FROM (SELECT user_id, max(created_at) AS ultimo FROM public.whatsapp_conversations WHERE role = 'user' GROUP BY user_id) c
WHERE c.user_id = p.id AND p.whatsapp_ultimo_entrante_at IS NULL;
