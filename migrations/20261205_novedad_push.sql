-- 2026-12-05 — Novedad: notificaciones push de respaldo y ventana de 24 h de WhatsApp.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Notificaciones de respaldo',
       'Si WhatsApp no puede avisarte, te llega una notificación. Actívala en Perfil.',
       'i-bell', 'config'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Notificaciones de respaldo');
