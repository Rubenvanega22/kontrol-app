-- 2026-11-26 — Novedad: Rutina diaria en una sola vista.
-- Aplicar DESPUÉS de desplegar.

INSERT INTO public.novedades (publicada_at, titulo, descripcion, icono, pantalla)
SELECT now(), 'Tu rutina en una sola vista',
       'El mes completo a la vista y botones para Hoy, Resumen, Indicadores y Mis rutinas.',
       'i-rep', 'rutina'
WHERE NOT EXISTS (SELECT 1 FROM public.novedades WHERE titulo = 'Tu rutina en una sola vista');
