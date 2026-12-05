-- 2026-12-05 — Varios avisos a la vez: respuesta citada, mensaje con letras y dudas guardadas.
-- Aplicar ANTES de desplegar (el código nuevo escribe estas columnas).
--
-- whatsapp_alerts:
--   items       lo que se puede responder de ese aviso: [{ tipo: rutina|pago|actividad|proyecto, nombre, ... }]
--   grupo       si salió junto con otros, las letras del mensaje (A = primer elemento)
--   respondidos claves ya contestadas por WhatsApp (A.clave en lib/avisos-respuesta.js)
-- whatsapp_dudas: una respuesta que no se supo a cuál aviso iba, guardada hasta aclararla.

ALTER TABLE public.whatsapp_alerts
  ADD COLUMN IF NOT EXISTS items jsonb,
  ADD COLUMN IF NOT EXISTS grupo jsonb,
  ADD COLUMN IF NOT EXISTS respondidos jsonb NOT NULL DEFAULT '[]'::jsonb;

-- La respuesta citada busca el aviso por el sid del mensaje.
CREATE INDEX IF NOT EXISTS whatsapp_alerts_twilio_sid_idx ON public.whatsapp_alerts (twilio_sid);
CREATE INDEX IF NOT EXISTS whatsapp_alerts_tel_intento_idx ON public.whatsapp_alerts (telefono, ultimo_intento_at DESC);

CREATE TABLE IF NOT EXISTS public.whatsapp_dudas (
  id           bigserial PRIMARY KEY,
  phone        text NOT NULL,
  user_id      uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  texto        text NOT NULL,              -- lo que escribió ("1", "Minoxiden 1"…)
  respuesta    text,                       -- '1' | '2' | '3', o null si tampoco se entendió
  opciones     jsonb NOT NULL DEFAULT '[]'::jsonb,
  alertas      jsonb NOT NULL DEFAULT '[]'::jsonb,  -- ids de whatsapp_alerts a anotar al resolver
  pregunta_sid text,                       -- sid de "¿Es por…?", para la respuesta citada
  recordada    boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  resuelta_at  timestamptz
);
CREATE INDEX IF NOT EXISTS whatsapp_dudas_abiertas_idx ON public.whatsapp_dudas (phone, created_at DESC) WHERE resuelta_at IS NULL;

-- Tabla del sistema: solo el backend (service key) la usa.
ALTER TABLE public.whatsapp_dudas ENABLE ROW LEVEL SECURITY;
