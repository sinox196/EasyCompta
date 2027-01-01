import { Router } from 'express';
import { requireAuth } from '../auth.js';

export function syncRouter(service) {
  const router = Router();
  router.use((req,res,next) => {
    res.set('Cache-Control','no-store');
    const local = ['127.0.0.1','::ffff:127.0.0.1','::1'].includes(req.socket.remoteAddress);
    const host = req.get('host');
    if (!local || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host) ||
        (req.method!=='GET' && (!req.is('application/json') || req.get('origin')!=='http://'+host))) {
      return res.status(403).json({error:'Ouvrez EasyCompta sur ce poste via localhost.'});
    }
    next();
  },requireAuth);
  router.get('/',async (req,res) => res.json(await service.view(req.user)));
  router.post('/:op',async (req,res) => res.json(await service.action(req.user,req.params.op,req.body)));
  router.use((err,req,res,next) => {
    if (err.sync || err.code==='P0001') return res.status(409).json({error:err.message});
    console.warn('[sync]',err.code || err.name);
    res.status(409).json({error:err.code==='EADDRINUSE' ? 'Port 47832 déjà utilisé.' :
      'Échange impossible. Vérifiez l’invitation, le réseau privé et le poste distant.'});
  });
  return router;
}
