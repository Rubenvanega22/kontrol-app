-- 2026-11-26 — Novedad: rutinas varias veces al día.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Rutinas varias veces al día',
       'Pon de 2 a 6 horas, o cada X horas, y recibe un aviso por cada vez.',
       'i-rep', 'rutina'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Rutinas varias veces al día');
