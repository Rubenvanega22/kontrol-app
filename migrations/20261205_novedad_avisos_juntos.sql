-- 2026-12-05 — Novedad: varios avisos en un solo mensaje y respuesta citada.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Avisos juntos, sin confusiones',
       'Si te llegan varios avisos a la vez, vienen en un solo mensaje con letras: responde A1 B2 o "todas 1". También puedes responder citando el aviso. Si no sé a cuál respondes, te pregunto y no se pierde.',
       'i-wa', 'whatsapp'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Avisos juntos, sin confusiones');
