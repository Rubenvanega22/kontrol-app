-- 2026-11-26 — Novedad de la función Rutina diaria.
-- Aplicar DESPUÉS de desplegar (y de 20261126_rutinas.sql, que admite la pantalla 'rutina').

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Rutina diaria',
       'Programa tus rutinas, márcalas por WhatsApp o aquí y sigue tu racha del mes.',
       'i-rep', 'rutina'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Rutina diaria');
