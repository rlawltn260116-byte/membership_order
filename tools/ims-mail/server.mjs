import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MailService, createTransport } from './core.mjs';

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
      for await (const chunk of req) {size+=chunk.length;if(size>20_000_000) throw new Error('업로드 용량을 초과했습니다.');chunks.push(chunk);}
      let data;
      try {data=JSON.parse(Buffer.concat(chunks).toString('utf8'));} catch {throw new Error('요청 형식이 올바르지 않습니다.');}
      if(req.url === '/drafts') return reply(200,await service.upload(data.files));
      if(req.url === '/send') return reply(200,await service.send(data.id,{reviewed:data.reviewed,mode:data.mode}));
      return reply(404,{error:'지원하지 않는 요청입니다.'});
    } catch(error) {
      // 서비스 응답·토큰·주소를 예외 원문에 담지 않는다.
      const message = /^[가-힣0-9A-Za-z ··~\-()]+[.。]?$/.test(error.message) ? error.message : '처리할 수 없습니다. 서버 설정과 발송 기록을 확인하세요.';
      reply(400,{error:message});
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
  server.listen(4319,'127.0.0.1',()=>console.log('IMS 시험 메일 서버가 127.0.0.1:4319에서 대기합니다. 실제 업체 발송은 꺼져 있습니다.'));
}
