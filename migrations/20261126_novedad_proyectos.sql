-- 2026-11-26 — Novedad: proyectos para medir horas de trabajo.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Proyectos: mide tus horas',
       'Registra cuántas horas trabajas en cada proyecto y mira tu meta de la semana.',
       'i-rep', 'rutina'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Proyectos: mide tus horas');
