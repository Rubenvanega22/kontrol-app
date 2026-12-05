-- 2026-12-05 — Novedad: varios avisos en un solo mensaje y respuesta citada.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Avisos juntos, sin confusiones',
       'Varios avisos llegan en un mensaje con letras: responde A1 B2. Si dudo, te pregunto.',
       'i-wa', 'whatsapp'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Avisos juntos, sin confusiones');
