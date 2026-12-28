import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MailService, createTransport, safeMessage } from './core.mjs';

export function createMailServer({config, ledgerDir, transport}) {
  const service = new MailService({config,ledgerDir,transport:transport || createTransport(config)});
  const origins = config.allowedOrigins || ['http://localhost:3000'];
  const server = createServer(async (req,res) => {
    const reply = (status,data) => {res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(data));};
    // 루프백 바인딩과 Host/Origin 검사로 DNS 재바인딩과 다른 사이트의 요청을 거부한다.
    if(!/^127\.0\.0\.1:\d+$/.test(req.headers.host || '') || !origins.includes(req.headers.origin)) return reply(403,{error:'허용되지 않은 연결입니다.'});
    res.setHeader('Access-Control-Allow-Origin',req.headers.origin);
    res.setHeader('Vary','Origin');
    if(req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods','POST, GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers','Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network','true');
      res.writeHead(204); return res.end();
    }
    try {
      if(req.method === 'GET' && req.url === '/history') return reply(200,await service.history());
      if(req.method !== 'POST' || !req.headers['content-type']?.startsWith('application/json')) return reply(400,{error:'JSON 요청이 필요합니다.'});
      let size=0; const chunks=[];
      for await (const chunk of req) {size+=chunk.length;if(size>20_000_000) throw Object.assign(new Error('업로드 용량을 초과했습니다.'),{safe:true});chunks.push(chunk);}
      let data;
      try {data=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw Object.assign(new Error('요청 형식이 올바르지 않습니다.'),{safe:true});}
      if(req.url === '/drafts') return reply(200,await service.upload(data.files,{autoSend:data.autoSend === true}));
      if(req.url === '/send') return reply(200,await service.send(data.id,{reviewed:data.reviewed,mode:data.mode}));
      return reply(404,{error:'지원하지 않는 요청입니다.'});
    } catch(error) {
      // 서비스 응답·토큰·주소를 예외 원문에 담지 않는다.
      reply(400,{error:safeMessage(error)});
    }
  });
  return {server,service};
}

if(process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const configPath=process.env.IMS_MAIL_CONFIG;
  if(!configPath) throw new Error('IMS_MAIL_CONFIG에 저장소 밖 비밀 설정 파일 경로를 지정하세요.');
  const config=JSON.parse(await readFile(configPath,'utf8'));
  const ledgerDir=path.join(path.dirname(path.resolve(configPath)),'ims-mail-ledger');
  const {server}=createMailServer({config,ledgerDir});
  server.listen(4319,'127.0.0.1',()=>console.log(`IMS 메일 서버가 127.0.0.1:4319에서 대기합니다. 자동 발송 ${config.autoSend?.enabled === true ? `켜짐(${config.autoSend.mode ?? 'dry-run'})` : '꺼짐'}. 실제 업체 발송은 금지되어 있습니다.`));
}
