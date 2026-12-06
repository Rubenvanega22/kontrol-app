-- 2026-12-05 — Novedad: avisos atrasados en un solo mensaje; respuesta citada por su texto.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Avisos atrasados en un mensaje',
       'Si WhatsApp estuvo cerrado, al volver te llegan juntos con letras. Cita el que quieras.',
       'i-wa', 'whatsapp'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Avisos atrasados en un mensaje');
