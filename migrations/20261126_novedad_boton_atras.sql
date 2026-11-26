-- 2026-11-26 — Novedad: el botón atrás de Android cierra lo que está abierto.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'El botón atrás ya no te saca',
       'El botón atrás de tu celular cierra lo que abriste y te deja donde estabas.',
       'i-home', 'inicio'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'El botón atrás ya no te saca');
