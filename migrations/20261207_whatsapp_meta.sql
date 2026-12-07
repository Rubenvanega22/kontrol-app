-- 2026-12-07 — WhatsApp por la API de Meta (número +57 301 716 0646), fase 1.
-- Aplicar ANTES de desplegar (el código nuevo escribe estas tablas y columnas).
--
-- whatsapp_entrantes: ids de Meta ya atendidos. Meta reenvía un mensaje si la confirmación
--   tarda; con esto no se atiende dos veces.
-- whatsapp_salientes: el texto de cada mensaje que manda el bot por Meta. Meta no deja
--   releer un mensaje enviado, y la respuesta citada necesita saber qué decía.
-- profiles.whatsapp_meta_entrante_at: último mensaje del usuario al número de Meta. Su
--   ventana de 24 h es aparte de la del sandbox (whatsapp_ultimo_entrante_at).

CREATE TABLE IF NOT EXISTS public.whatsapp_entrantes (
  wamid        text PRIMARY KEY,
  recibido_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.whatsapp_salientes (
  wamid       text PRIMARY KEY,
  telefono    text NOT NULL,
  texto       text NOT NULL,
  plantilla   text,                        -- nombre de la plantilla, si salió como plantilla
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS whatsapp_salientes_tel_idx ON public.whatsapp_salientes (telefono, created_at DESC);

ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS whatsapp_meta_entrante_at timestamptz;

-- Tablas del sistema: solo el backend (service key) las usa.
ALTER TABLE public.whatsapp_entrantes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.whatsapp_salientes ENABLE ROW LEVEL SECURITY;
