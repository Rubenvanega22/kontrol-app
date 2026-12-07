-- 2026-12-07 — Novedad: avisos de WhatsApp aunque pase un día sin escribirle al bot (plantillas de Meta).
-- Aplicar cuando las plantillas estén aprobadas (antes, fuera de las 24 h el aviso sale solo como notificación).

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Avisos de WhatsApp sin cortes',
       'Tus avisos te siguen llegando aunque pase un día sin escribirle al bot.',
       'i-bell', 'inicio'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Avisos de WhatsApp sin cortes');
