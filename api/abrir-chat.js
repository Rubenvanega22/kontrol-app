// /api/abrir-chat.js — Enlace del botón "Abrir mensaje" de la plantilla de mensaje programado.
// Meta no deja enlaces directos a WhatsApp (wa.me) en los botones de una plantilla: el botón
// apunta a /m/<número>?text=<mensaje> en Kontrol y aquí se redirige al chat con el mensaje listo.
// Solo redirige a wa.me con un número válido: no sirve para mandar a otro sitio.
module.exports = function handler(req, res) {
  const numero = String(req.query?.n || '').replace(/\D/g, '');
  const texto = String(req.query?.text || '').slice(0, 2000);
  if (!/^\d{8,15}$/.test(numero)) {
    res.statusCode = 400;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.end('Enlace inválido');
  }
  res.statusCode = 302;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', `https://wa.me/${numero}${texto ? `?text=${encodeURIComponent(texto)}` : ''}`);
  res.end();
};
