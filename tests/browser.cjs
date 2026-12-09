const fs=require('fs'),http=require('http'),path=require('path'),os=require('os'),{spawn}=require('child_process');
const root=path.resolve(process.env.SKRYBBLE_WEB_ROOT || path.join(__dirname,'../dist'));
const errors=[];
// PDG debug builds write these informational directory banners to stderr.
const directoryBanner=/^Using (Application|Data|Resource) directory \[[^\r\n]*\]$/;
const server=http.createServer((req,res)=>{try{const p=path.join(root,new URL(req.url,'http://localhost').pathname);const file=p.endsWith('/')?p+'index.html':p;res.setHeader('Content-Type',file.endsWith('.wasm')?'application/wasm':file.endsWith('.js')?'text/javascript':'text/html');const content=fs.readFileSync(file);res.end(file.endsWith('/main.js') ? content.toString().replace('const app = new DrawingApp(process.argv);','const app = new DrawingApp(process.argv); window.__skrybbleTestApp=app;') : content);}catch(e){res.writeHead(404);res.end('Missing');}});
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'skrybble-smoke-'));
const chrome=spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',['--headless=new','--enable-unsafe-swiftshader','--remote-debugging-pipe','--no-first-run','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows','--user-data-dir='+profile,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
let seq=0,buffer='';const pending=new Map();
chrome.stdio[4].on('data',b=>{buffer+=b;let n;while((n=buffer.indexOf('\0'))>=0){const m=JSON.parse(buffer.slice(0,n));buffer=buffer.slice(n+1);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);if(m.method==='Runtime.consoleAPICalled' && m.params.type==='error'){const message=m.params.args.map(a=>a.value || a.description).join(' ');if(!directoryBanner.test(message) && !/^(WARNING: using emscripten GL |glfwSetInputMode called with GLFW_STICKY_(KEYS|MOUSE_BUTTONS) mode not implemented)/.test(message))errors.push(message);}if(pending.has(m.id)){const {resolve,reject,timer}=pending.get(m.id);clearTimeout(timer);pending.delete(m.id);m.error?reject(Error(m.error.message)):resolve(m.result);}}});
const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++seq;const timer=setTimeout(()=>reject(Error('Timeout '+method)),15000);pending.set(id,{resolve,reject,timer});chrome.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');});
const delay=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{await new Promise(r=>server.listen(0,'127.0.0.1',r));const {targetId}=await send('Target.createTarget',{url:'about:blank'});const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});// Wait for a PDG draw frame, rather than Chrome's independent animation clock.
const call=async(m,p)=>{
    const result=await send(m,p,sessionId);
    if(m==='Input.dispatchKeyEvent' || m==='Input.dispatchMouseEvent') {
        // Capture after Chrome acknowledges dispatch. A frame between the old
        // pre-dispatch snapshot and the event could otherwise satisfy this wait
        // before PDG processes the input, making gesture assertions intermittent.
        const frame=(await send('Runtime.evaluate',{expression:'__skrybbleTestApp.drawingController._lastAnimationFrame',returnByValue:true},sessionId)).result.value;
        const settled=await send('Runtime.evaluate',{expression:`new Promise((resolve,reject)=>{const start=performance.now();const check=()=>{
            if(__skrybbleTestApp.drawingController._lastAnimationFrame!==${JSON.stringify(frame)})resolve(true);
            else if(performance.now()-start>5000)reject(Error('PDG did not process an input frame'));
            else setTimeout(check,10);};check();})`,awaitPromise:true},sessionId);
        if(settled.exceptionDetails)throw Error(settled.exceptionDetails.exception?.description || settled.exceptionDetails.text);
    }
    return result;
};const evalPage=async expression=>{const r=await call('Runtime.evaluate',{expression,returnByValue:true});if(r.exceptionDetails)throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);return r.result.value;};
await call('Page.enable');await call('Runtime.enable');await call('Emulation.setDeviceMetricsOverride',{width:1280,height:960,deviceScaleFactor:1,mobile:false});await call('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/'});await call('Page.bringToFront');
let ready=false;for(let i=0;i<120;i++){await delay(250);const status=await evalPage('document.documentElement.dataset.status');if(status==='failed')throw Error(await evalPage('document.getElementById("status").textContent'));if(status==='ready'){ready=true;break;}}if(!ready)throw Error('Startup timed out');
const poseFile=path.join(__dirname,'fixtures/t-pose.flat.pdgdrawing');
{
    const bytes=fs.readFileSync(poseFile),base64=bytes.toString('base64');
    const count=380;
    if(!await evalPage(`(()=> {
        const raw=atob(${JSON.stringify(base64)}),bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
        FS.mkdirTree('/uploads');FS.writeFile('/uploads/pose.pdgdrawing',bytes);
        const controller=__skrybbleTestApp.drawingController;
        if(!controller.openDrawingFile('/uploads/pose.pdgdrawing') || controller.drawing.getShapeCount()!==${count})return false;
        if(!controller.saveAs('/uploads/export.pdgdrawing'))return false;
        const saved=FS.readFile('/uploads/export.pdgdrawing');
        if(saved.length!==bytes.length || saved.some((v,i)=>v!==bytes[i]))return false;
        const ink=controller.drawing.getShapes().at(-1);let captured;
        ink.drawArtwork({drawPolygon:(p,a)=>captured=a.getLineStyle()});
        if(captured!==pdg.lineStyle_None)return false;
        controller.drawing.clearShapes();controller.currentFilename=null;controller.navigation.setCanvas(1024,1024);controller.navigation.reset();
        return true;
    })()`))throw Error('Browser PDG pose import/save did not round trip');
    console.log('PASS: browser native PDG pose import and byte-identical Save As');
}
if(!await evalPage(`(()=> {
    FS.mkdirTree('/uploads');
    if(typeof pdg.Serializer.prototype.serializeDrawing!=='function')throw Error('Browser runtime lacks native drawing codec');
    const art=pdg.createDrawing();
    art.addText('Café 世界',new pdg.Rect(4,4,92,28),new pdg.Attributes().textSize(18).fillColor('red'));
    const imagePort=pdg.gfx.createOffscreenPort(new pdg.Rect(8,8));
    imagePort.drawRect(new pdg.Rect(8,8),new pdg.Attributes().fillColor('blue').lineStyle(pdg.lineStyle_None));
    art.addImage(new pdg.Rect(10,40,30,60),new pdg.Image(imagePort),new pdg.Attributes().fitType(pdg.fit_Fill));
    const writer=new pdg.Serializer();writer.setResourceMode(pdg.serialization_Complete);writer.serializeDrawing(art);
    const block=writer.getDataPtr(),bytes=new Uint8Array(block.getDataSize());
    for(let i=0;i<bytes.length;++i)bytes[i]=block.getByte(i);
    const reader=new pdg.Deserializer();reader.setDataPtr(bytes);const restored=reader.deserializeDrawing();
    if(restored.getElement(0).getText()!=='Café 世界' || restored.getElement(1).type()!==pdg.type_Image)return false;
    const port=pdg.gfx.createOffscreenPort(new pdg.Rect(96,72));
    port.drawDrawing(art,new pdg.Point(0,0),new pdg.Attributes());const before=new pdg.Image(port);
    port.clear();port.drawDrawing(restored,new pdg.Point(0,0),new pdg.Attributes());const after=new pdg.Image(port);
    let match=true;
    for(let y=0;y<72;y++)for(let x=0;x<96;x++) {
        const a=before.getPixel(x,y),b=after.getPixel(x,y);
        for(const k of ['red','green','blue','alpha'])if(Math.abs(a[k]-b[k])>.01)match=false;
    }
    if(after.getPixel(20,50).blue<.9)match=false;
    const c=__skrybbleTestApp.drawingController;FS.writeFile('/uploads/mixed.pdgdrawing',bytes);
    if(!c.openDrawingFile('/uploads/mixed.pdgdrawing') || c.drawing.getShapes()[0].constructor.name!=='NativeDrawing')return false;
    if(!c.saveAs('/uploads/mixed-save.pdgdrawing') || !c.loadFile('/uploads/mixed-save.pdgdrawing'))return false;
    if(!c.saveAs('/uploads/mixed.skrbl') || !c.loadFile('/uploads/mixed.skrbl'))return false;
    c.drawing.clearShapes();c.currentFilename=null;c.navigation.setCanvas(1024,1024);c.navigation.reset();
    pdg.gfx.closeGraphicsPort(port);pdg.gfx.closeGraphicsPort(imagePort);
    return match;
})()`))throw Error('Browser native text/image drawing round trip failed');
console.log('PASS: browser native text, embedded images and mixed drawing Save As');
const key=async (text,code,virtual)=> {
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:text,code,windowsVirtualKeyCode:virtual,text});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:text,code,windowsVirtualKeyCode:virtual});
};
const shortcut=async value=> {
    const shifted=value.startsWith('Shift+') || value==='?';
    const char=value.replace('Shift+',''),code=char==='?'?'Slash':'Key'+char.toUpperCase(),virtual=char==='?'?191:char.charCodeAt(0);
    if(shifted)await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:char,code,windowsVirtualKeyCode:virtual,text:char,modifiers:shifted?8:0});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:char,code,windowsVirtualKeyCode:virtual,modifiers:shifted?8:0});
    if(shifted)await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
};
const click=async (x,y)=> {
    await call('Input.dispatchMouseEvent',{type:'mousePressed',x,y,button:'left',clickCount:1});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',x,y,button:'left',clickCount:1});
};
const shot=async()=> {await delay(350);return (await call('Page.captureScreenshot',{format:'png'})).data;};
if(!await evalPage(`(()=> {
    const port=pdg.gfx.createOffscreenPort(new pdg.Rect(200,140));
    try {
        port.drawLine(new pdg.Point(20,70),new pdg.Point(180,70),new pdg.Attributes().lineColor('black').lineThickness(64));
        const image=new pdg.Image(port);let pixels=0;
        for(let y=35;y<=105;y++)if(image.getPixel(100,y).alpha>.5)pixels++;
        return pixels>=62 && pixels<=66;
    } finally {pdg.gfx.closeGraphicsPort(port);}
})()`))throw Error('Browser renderer did not preserve a 64-pixel stroke');
const before=await shot();
await key('m','KeyM',77);
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:400,y:400});
if(!await evalPage('document.querySelector("canvas").style.cursor==="crosshair"'))throw Error('Shape tool did not use crosshair cursor');
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:250,y:250,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:550,y:450,button:'left',buttons:1});
const freeRect=JSON.parse(await evalPage('JSON.stringify({w:__skrybbleTestApp.drawingController.toolManager.currentShape.width,h:__skrybbleTestApp.drawingController.toolManager.currentShape.height})'));
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});
if(!await evalPage('Math.abs(Math.abs(__skrybbleTestApp.drawingController.toolManager.currentShape.width)-Math.abs(__skrybbleTestApp.drawingController.toolManager.currentShape.height))<.01'))throw Error('Stationary Shift press did not constrain the rectangle'); 
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
if(!await evalPage(`Math.abs(__skrybbleTestApp.drawingController.toolManager.currentShape.width-${freeRect.w})<.01 && Math.abs(__skrybbleTestApp.drawingController.toolManager.currentShape.height-${freeRect.h})<.01`))throw Error('Stationary Shift release did not restore the rectangle');

await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:550,y:450,button:'left',clickCount:1});
const drawn=await shot();if(before===drawn)throw Error('Rectangle was not rendered');
await key('t','KeyT',84);await click(300,500);
for(const character of 'Hello PDG')await key(character,'Key'+character.toUpperCase(),character.toUpperCase().charCodeAt(0));
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'ArrowLeft',code:'ArrowLeft',windowsVirtualKeyCode:37});
await key('X','KeyX',88);
if(!await evalPage('__skrybbleTestApp.drawingController.textEdit.shape.text === "Hello PDXG"'))throw Error('ArrowLeft did not move the text caret');
await key('\b','Backspace',8);
if(!await evalPage('__skrybbleTestApp.drawingController.textEdit.shape.text === "Hello PDG"'))throw Error('Backspace did not delete at the caret');
if(process.env.SKRYBBLE_TEXT_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_TEXT_SCREENSHOT,Buffer.from(await shot(),'base64'));
await key('\r','Enter',13);const text=await shot();if(text===drawn)throw Error('Text was not rendered');
const textCenter=JSON.parse(await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.drawing.getShapes().find(s=>s.text).getCenterPoint())'));
await shortcut('Shift+T');
if(!await evalPage('!!__skrybbleTestApp.drawingController.fontPickerController'))throw Error('Shift+T did not open font picker');
if(process.env.SKRYBBLE_FONT_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_FONT_SCREENSHOT,Buffer.from(await shot(),'base64'));
const fontRect=await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.fontPickerController.popupRect)');
const fr=JSON.parse(fontRect),area=await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.port.getDrawingArea())');
const scale=1280/(JSON.parse(area).right-JSON.parse(area).left),scaleY=960/(JSON.parse(area).bottom-JSON.parse(area).top);
await click((fr.left+30)*scale,(fr.top+80)*scaleY);
await click((fr.left+50)*scale,(fr.top+282)*scaleY);
const styledCenter=JSON.parse(await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.drawing.getShapes().find(s=>s.text).getCenterPoint())'));
if(Math.hypot(styledCenter.x-textCenter.x,styledCenter.y-textCenter.y)>.01)throw Error('Changing font moved the text center');
if(!await evalPage('!__skrybbleTestApp.drawingController.fontPickerController'))throw Error('Apply did not close font picker');
if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapes().some(s=>s.text && s.fontName==="Times New Roman")'))throw Error('Font picker did not apply serif font: '+await evalPage('JSON.stringify({picker:__skrybbleTestApp.drawingController.fontPickerController?.value,defaults:__skrybbleTestApp.drawingController.textDefaults,shapes:__skrybbleTestApp.drawingController.drawing.getShapes().map(s=>({text:s.text,font:s.fontName,selected:s.selected}))})')); 
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:400,y:400});
await evalPage('window.skrybbleZoom=[];const zoom=pdg.Camera.prototype.setZoom;pdg.Camera.prototype.setZoom=function(value){window.skrybbleZoom.push(value);return zoom.call(this,value);};');
const selectedFocus=await evalPage(`(()=> {
    const c=__skrybbleTestApp.drawingController;
    const point=c.navigation.toWorld(c.navigationAnchor(new pdg.Point(200,200)));
    window.zoomFocus=point;
    return JSON.stringify(c.navigation.toView(point));
})()`);
await call('Input.dispatchMouseEvent',{type:'mouseWheel',x:400,y:400,deltaX:0,deltaY:-120,modifiers:0});
await delay(150);
const zoomValues=await evalPage('window.skrybbleZoom');if(!zoomValues.some(value=>value>1))throw Error('Unmodified wheel did not update camera zoom: '+JSON.stringify(zoomValues)+' '+JSON.stringify(errors)+' '+await evalPage('JSON.stringify({active:__skrybbleTestApp.drawingController.active,picker:!!__skrybbleTestApp.drawingController.fontPickerController,area:__skrybbleTestApp.drawingController.backgroundView.getViewArea(),rect:document.querySelector("canvas").getBoundingClientRect()})')); 
const zoom=await shot();if(zoom===text)throw Error('Unmodified wheel did not zoom');
if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.navigation.camera.getZoom()-Math.exp(.12))<.001'))throw Error('Browser wheel zoom was applied more than once');
const selectedAfter=JSON.parse(await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.navigation.toView(window.zoomFocus))'));
const selectedBefore=JSON.parse(selectedFocus);
if(Math.hypot(selectedAfter.x-selectedBefore.x,selectedAfter.y-selectedBefore.y)>.01)throw Error('Browser wheel moved the selected zoom focus');
// With no selection, actual browser pointer coordinates must remain fixed.
await evalPage(`(()=> {
    const c=__skrybbleTestApp.drawingController;
    window.zoomSelection=c.drawing.getShapes().filter(s=>s.selected);
    window.zoomSelection.forEach(s=>s.selected=false);
    const area=c.port.getDrawingArea();
    window.zoomCursor=new pdg.Point(area.left+400/1280*area.width(),area.top+400/960*area.height());
    window.zoomCursorWorld=c.navigation.toWorld(window.zoomCursor);
})()`);
await call('Input.dispatchMouseEvent',{type:'mouseWheel',x:400,y:400,deltaX:0,deltaY:120,modifiers:0});
await delay(150);
if(!await evalPage(`(()=> {
    const c=__skrybbleTestApp.drawingController,p=c.navigation.toView(window.zoomCursorWorld);
    window.zoomSelection.forEach(s=>s.selected=true);
    return Math.hypot(p.x-window.zoomCursor.x,p.y-window.zoomCursor.y)<.01;
})()`))throw Error('Browser wheel moved the point under the cursor: '+await evalPage('JSON.stringify({cursor:window.zoomCursor,world:window.zoomCursorWorld,actual:__skrybbleTestApp.drawingController.navigation.toView(window.zoomCursorWorld),zoom:__skrybbleTestApp.drawingController.navigation.camera.getZoom(),rect:document.querySelector("canvas").getBoundingClientRect()})')); 

await key('h','KeyH',72);
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:400,y:400,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:500,y:480,button:'left',buttons:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:500,y:480,button:'left',clickCount:1});
const pan=await shot();if(pan===zoom)throw Error('Pan did not move the canvas');
const handles=await evalPage(`(()=> {
    const c=__skrybbleTestApp.drawingController;
    const points=Array.from({length:25},(_,i)=>c.navigation.toWorld(new pdg.Point(100+i*12,200+Math.sin(i/4)*25)));
    const shape=new (c.drawing.getShapeClasses().Spline)([{...points[0]},...points,{...points[points.length-1]}]);
    shape.selected=true;c.drawing.addShape(shape);
    const port=pdg.gfx.createOffscreenPort(c.port.getDrawingArea());
    try {
        c.backgroundView.drawSelf(port,0);
        const image=new pdg.Image(port);
        return points.every((point,index)=> {
            const view=c.navigation.toView(point);
            for(let dx=-2;dx<=2;dx++) for(let dy=-2;dy<=2;dy++) {
                const pixel=image.getPixel(Math.round(view.x)+dx,Math.round(view.y)+dy);
                // The duplicated first/last control handles cover these endpoints in green.
                const control=index===0 || index===points.length-1;
                if(control ? pixel.green>.4 && pixel.red<.1 && pixel.blue<.1 :
                    pixel.red>.9 && pixel.green<.1 && pixel.blue<.1) return true;
            }
            return false;
        });
    } finally {c.drawing.removeShape(shape);pdg.gfx.closeGraphicsPort(port);}
})()`);
if(!handles)throw Error('Freehand handles drifted away from the curve after pan and zoom');
await evalPage('__skrybbleTestApp.drawingController.navigation.reset()');
await key('z','KeyZ',90);
if(!await evalPage('__skrybbleTestApp.drawingController.navigation.camera.getZoom()>1'))throw Error('Z did not zoom in');
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});
await call('Input.dispatchKeyEvent',{type:'keyDown',key:'Z',code:'KeyZ',windowsVirtualKeyCode:90,text:'Z',modifiers:8});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Z',code:'KeyZ',windowsVirtualKeyCode:90,modifiers:8});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.navigation.camera.getZoom()-1)<.001'))throw Error('Shift+Z did not zoom out');
await evalPage('__skrybbleTestApp.drawingController.navigation.zoomAt(.25,new pdg.Point(320,240))');
await key('\\','Backslash',220);
await call('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,text:' '});
const location=await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.navigation.camera.getLocation())');
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:400,y:400,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:450,y:450,button:'left',buttons:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:450,y:450,button:'left',clickCount:1});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
if(location===await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.navigation.camera.getLocation())'))throw Error('Space-drag did not pan a page that fits in the window');
if(!await evalPage('!__skrybbleTestApp.drawingController.spaceHeld && !__skrybbleTestApp.drawingController.toolManager.isDrawing'))throw Error('Space-drag left drawing or keyboard capture active');
await evalPage('__skrybbleTestApp.drawingController.navigation.reset()');
const escape=async()=> {
    await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await shot();
};
await key('t','KeyT',84);await click(600,600);
if(!await evalPage('document.querySelector("canvas").style.cursor==="text"'))throw Error('Text tool did not use I-beam cursor');await key('X','KeyX',88);
await evalPage('__skrybbleTestApp.drawingController.showErrorMessage("Open failed: unable to read drawing"); true');
const errorBanner=await shot();
if(process.env.SKRYBBLE_ERROR_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_ERROR_SCREENSHOT,Buffer.from(errorBanner,'base64'));
if(!await evalPage(`(()=>{const v=__skrybbleTestApp.drawingController.backgroundView,color=v._notificationStyles[0].getFillColor();
    return color.red>color.green*2 && v._notificationStyles[1].getTextSize()===18;})()`))throw Error('Error notification did not use red and natural-size text');
await escape();
if(!await evalPage('!__skrybbleTestApp.drawingController.saveMessage && !!__skrybbleTestApp.drawingController.textEdit'))throw Error('Escape did not dismiss notification before text editing');
await escape();
if(!await evalPage('!__skrybbleTestApp.drawingController.textEdit && __skrybbleTestApp.drawingController.toolManager.currentTool === "select"')) throw Error('Escape did not leave text editing');
await shortcut('Shift+P');await click(250,250);await click(500,250);await click(400,450);await escape();
if(!await evalPage('!__skrybbleTestApp.drawingController.toolManager.isDrawing && __skrybbleTestApp.drawingController.toolManager.currentTool === "select"')) throw Error('Escape did not finish polygon');
await shortcut('Shift+W');await shot();
await key('\r','Enter',13);await shot();
const magnifierSlot=JSON.parse(await evalPage(`(()=> {
    const c=__skrybbleTestApp.drawingController,area=c.port.getDrawingArea();
    c.navigation.reset();
    return JSON.stringify({x:c.toolPaletteView.slotWidth()*2.5*1280/area.width(),y:25*960/area.height()});
})()`));
await click(magnifierSlot.x,magnifierSlot.y);
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:400,y:400});
if(!await evalPage('__skrybbleTestApp.drawingController.toolManager.currentTool==="zoom" && document.querySelector("canvas").style.cursor==="zoom-in"'))throw Error('Magnifier tool/cursor was not selected');
await click(400,400);
if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.navigation.camera.getZoom()-1.25)<.001'))throw Error('Magnifier click did not zoom in');
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});
if(!await evalPage('document.querySelector("canvas").style.cursor==="zoom-out"'))throw Error('Shift did not change the magnifier cursor');
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:400,y:400,button:'left',clickCount:1,modifiers:8});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:400,y:400,button:'left',clickCount:1,modifiers:8});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.navigation.camera.getZoom()-1)<.001'))throw Error('Shift magnifier click did not zoom out');
for(const [keyName,code,virtual,modifier] of [['Alt','AltLeft',18,1],['Control','ControlLeft',17,2]]) {
    await evalPage('__skrybbleTestApp.drawingController.navigation.reset()');
    await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:keyName,code,windowsVirtualKeyCode:virtual,modifiers:modifier});
    if(!await evalPage('document.querySelector("canvas").style.cursor==="zoom-out"'))throw Error(keyName+' did not show zoom-out cursor');
    await call('Input.dispatchMouseEvent',{type:'mousePressed',x:400,y:400,button:'left',clickCount:1,modifiers:modifier});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:400,y:400,button:'left',clickCount:1,modifiers:modifier});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:keyName,code,windowsVirtualKeyCode:virtual});
    if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.navigation.camera.getZoom()-.8)<.001'))throw Error(keyName+' click did not zoom out exactly once');
}
await evalPage('__skrybbleTestApp.drawingController.navigation.reset()');
await call('Input.dispatchMouseEvent',{type:'mousePressed',x:400,y:400,button:'right',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:400,y:400,button:'right',clickCount:1});
if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.navigation.camera.getZoom()-.8)<.001'))throw Error('Right click did not zoom out exactly once');
await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:magnifierSlot.x,y:magnifierSlot.y});
if(!await evalPage('document.querySelector("canvas").style.cursor==="default"'))throw Error('Toolbar retained a drawing cursor');
await shortcut('P');
if(!await evalPage('__skrybbleTestApp.drawingController.toolManager.currentTool==="bezier"'))throw Error('P did not select Pen');
const toolbarClick=async tool=> {
    const p=JSON.parse(await evalPage(`(()=> {
        const c=__skrybbleTestApp.drawingController,area=c.port.getDrawingArea();
        const tools=Object.values(c.toolManager.constructor.TOOLS);
        return JSON.stringify({x:(tools.indexOf('${tool}')+.5)*c.toolPaletteView.slotWidth()*1280/area.width(),y:25*960/area.height()});
    })()`));
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:p.x,y:p.y});
    await call('Input.dispatchMouseEvent',{type:'mousePressed',x:p.x,y:p.y,button:'left',clickCount:1});
    if(!await evalPage(`__skrybbleTestApp.drawingController.toolPaletteView.pressedTool==='${tool}'`))throw Error('Toolbar has no pressed feedback');
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:p.x,y:p.y,button:'left',clickCount:1});
    if(!await evalPage('__skrybbleTestApp.drawingController.toolPaletteView.pressedTool===null'))throw Error('Toolbar pressed feedback did not clear');
};
await toolbarClick('font');
if(!await evalPage('!!__skrybbleTestApp.drawingController.fontPickerController'))throw Error('Toolbar did not open font picker');
await toolbarClick('linewidth');
if(!await evalPage('!!__skrybbleTestApp.drawingController.lineWidthController && !__skrybbleTestApp.drawingController.fontPickerController'))throw Error('Toolbar could not switch between popups');
await toolbarClick('bezier');await toolbarClick('bezier');
if(!await evalPage('__skrybbleTestApp.drawingController.toolManager.currentTool==="bezier" && !__skrybbleTestApp.drawingController.activePicker()'))throw Error('Toolbar did not switch from popup to Pen');
await shortcut('?');const help=await shot();
if(!await evalPage('__skrybbleTestApp.drawingController.backgroundView._helpImage.getWidth() === __skrybbleTestApp.drawingController.port.getDrawingArea().width()')) throw Error('Help is not window-sized');
if(process.env.SKRYBBLE_HELP_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_HELP_SCREENSHOT,Buffer.from(help,'base64'));
await toolbarClick('select');
if(!await evalPage('!__skrybbleTestApp.drawingController.showHelp'))throw Error('Escape did not close help');
// Exercise a command chord through the browser's normalized physical-key feed.
await evalPage('__skrybbleTestApp.drawingController.navigation.camera.setZoom(2); true');
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17,modifiers:2});
await call('Input.dispatchKeyEvent',{type:'keyDown',key:'0',code:'Digit0',windowsVirtualKeyCode:48,text:'0',modifiers:2});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'0',code:'Digit0',windowsVirtualKeyCode:48,modifiers:2});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17});
if(!await evalPage('__skrybbleTestApp.drawingController.navigation.camera.getZoom()===1'))throw Error('Command reset did not use the normalized Ctrl+0 action');
await call('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,text:' '});
if(!await evalPage('__skrybbleTestApp.drawingController.spaceHeld'))throw Error('Space action did not become held');
await evalPage('window.dispatchEvent(new Event("blur")); true');
await shot();
if(!await evalPage('!__skrybbleTestApp.drawingController.spaceHeld && !__skrybbleTestApp.drawingController.panPosition'))throw Error('Browser focus loss left pan held');
await call('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
console.log('PASS: browser command precedence and focus-loss cancellation of held input');
// A tall imported page must accept a drag below the old 1024-pixel ceiling.
const endpoints=JSON.parse(await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;
    c.drawing.clearShapes();c.navigation.setCanvas(1600,2000);c.toolManager.setTool('line');c.updateToolSelection('line');
    const area=c.port.getDrawingArea(),rect=document.querySelector('canvas').getBoundingClientRect();
    const screen=point=>({x:rect.left+(point.x-area.left)*rect.width/area.width(),y:rect.top+(point.y-area.top)*rect.height/area.height()});
    return JSON.stringify({start:screen(c.navigation.toView(new pdg.Point(200,300))),end:screen(c.navigation.toView(new pdg.Point(1500,1700)))});})()`));
await call('Input.dispatchMouseEvent',{type:'mouseMoved',...endpoints.start});
await call('Input.dispatchMouseEvent',{type:'mousePressed',...endpoints.start,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',...endpoints.end,button:'left',buttons:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',...endpoints.end,button:'left',clickCount:1});
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,line=c.drawing.getShapes().at(-1);
    const tolerance=1/c.navigation.camera.getZoom();
    if(!line || Math.abs(line.x2-1500)>tolerance || Math.abs(line.y2-1700)>tolerance)return false;
    c.selectShape(line);return true;})()`))throw Error('Tall document drag was truncated '+JSON.stringify(endpoints)+': '+await evalPage(`JSON.stringify({shapes:__skrybbleTestApp.drawingController.drawing.getShapes().map(s=>({type:s.constructor.name,x:s.x,y:s.y,x2:s.x2,y2:s.y2})),tool:__skrybbleTestApp.drawingController.toolManager.currentTool})`));
const measurements=await shot();
if(process.env.SKRYBBLE_MEASURE_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_MEASURE_SCREENSHOT,Buffer.from(measurements,'base64'));
console.log('PASS: tall document line drag and selected-entity measurement rendering');
// Point selections use real Option/Shift input and remain active after release.
const pointFixture=async()=>JSON.parse(await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses();
    c.pointEditor.clear();c.drawing.clearShapes();c.undoStack=[];c.redoStack=[];c.navigation.setCanvas(600,400);
    const shape=new S.Polygon([{x:150,y:100},{x:300,y:100},{x:300,y:250},{x:150,y:250}],'#f8fafc','#334155',2);
    shape.selected=true;c.drawing.addShape(shape);c.toolManager.setTool('select');c.updateToolSelection('select');
    const area=c.port.getDrawingArea(),rect=document.querySelector('canvas').getBoundingClientRect();
    const screen=p=>{const v=c.navigation.toView(new pdg.Point(p));return {x:rect.left+(v.x-area.left)*rect.width/area.width(),y:rect.top+(v.y-area.top)*rect.height/area.height()};};
    return JSON.stringify({first:screen({x:150,y:100}),second:screen({x:300,y:100}),edge:screen({x:225,y:100}),start:screen({x:225,y:60}),end:screen({x:225,y:280})});})()`));
const clickAt=async(p,modifiers=0)=>{
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...p,modifiers});
    await call('Input.dispatchMouseEvent',{type:'mousePressed',...p,button:'left',clickCount:1,modifiers});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',...p,button:'left',clickCount:1,modifiers});
};
const ctrlCommand=async letter=>{
    await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17,modifiers:2});
    await call('Input.dispatchKeyEvent',{type:'keyDown',key:letter,code:'Key'+letter,windowsVirtualKeyCode:letter.charCodeAt(0),text:letter,modifiers:2});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:letter,code:'Key'+letter,windowsVirtualKeyCode:letter.charCodeAt(0),modifiers:2});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17});
};
const pointPositions=await pointFixture();
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Alt',code:'AltLeft',windowsVirtualKeyCode:18,modifiers:1});
await clickAt(pointPositions.first,1);
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:9});
await clickAt(pointPositions.second,9);
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:1});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Alt',code:'AltLeft',windowsVirtualKeyCode:18});
if(!await evalPage('__skrybbleTestApp.drawingController.pointEditor.active && __skrybbleTestApp.drawingController.pointEditor.count()===2'))throw Error('Option point selection did not persist');
const pointImage=await shot();
if(process.env.SKRYBBLE_POINTS_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_POINTS_SCREENSHOT,Buffer.from(pointImage,'base64'));
await ctrlCommand('C');await ctrlCommand('V');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes().at(-1);
    return c.drawing.getShapeCount()===2 && s.constructor.name==='BezierSpline' && s.points.length===2 && !s.fillColor;})()`))throw Error('Partial points did not paste as an open fragment');
const scissorsPositions=await pointFixture();await key('c','KeyC',67);
if(!await evalPage('__skrybbleTestApp.drawingController.toolManager.currentTool==="scissors"'))throw Error('C did not select scissors');
await clickAt(scissorsPositions.edge);
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes()[0];return c.undoStack.length===1 && s.constructor.name==='BezierSpline' && s.points.length===4;})()`))throw Error('Scissors click did not remove one polygon edge');
await ctrlCommand('Z');
await evalPage('__skrybbleTestApp.drawingController.selectShape(__skrybbleTestApp.drawingController.drawing.getShapes()[0]); true');
await call('Input.dispatchMouseEvent',{type:'mousePressed',...scissorsPositions.start,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',...scissorsPositions.end,button:'left',buttons:1});
await call('Input.dispatchMouseEvent',{type:'mouseReleased',...scissorsPositions.end,button:'left',clickCount:1});
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;return c.undoStack.length===1 && c.drawing.getShapeCount()===2 && c.drawing.getShapes().every(s=>s.constructor.name==='BezierSpline' && s.points.length===2);})()`))throw Error('Scissors drag did not remove both crossed edges');
console.log('PASS: Option point selection, partial Copy/Paste, scissors click/drag and undo');

await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses();
    c.pointEditor.clear();c.drawing.clearShapes();c.undoStack=[];c.redoStack=[];c.toolManager.setTool('select');
    const points=Array.from({length:61},(_,i)=>({x:150+i*3,y:150+20*Math.sin(i/8)}));
    const shape=new S.Polygon(points,'red','blue',2);shape.selected=true;c.drawing.addShape(shape);
    c.pointEditor.active=true;c.pointEditor.selection.set(shape,new Set(points.map((_,i)=>'a:'+i)));
    c.toolManager.setSmoothnessLevel(3);return true;})()`);
await ctrlCommand('L');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes()[0];
    return c.undoStack.length===1 && s.constructor.name==='BezierSpline' && s.points.length<61 && s.fillColor==='red' &&
        s.points[0].x===s.points.at(-1).x && s.points[0].y===s.points.at(-1).y && c.pointEditor.count()>0;})()`))throw Error('Ctrl+L did not fit selected points into a closed curve');
await shot();await ctrlCommand('Z');
if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapes()[0].constructor.name==="Polygon"'))throw Error('Curve fitting undo did not restore polygon');
await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes()[0];
    s.selected=true;c.pointEditor.active=true;c.pointEditor.selection.set(s,new Set([0,1,2,3,4,5].map(i=>'a:'+i)));return true;})()`);
await ctrlCommand('L');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,[poly,curve]=c.drawing.getShapes();
    return c.drawing.getShapeCount()===2 && poly.constructor.name==='Polygon' && poly.points.length===55 && !poly.selected &&
        curve.constructor.name==='BezierSpline' && curve.fillColor===null && curve.points[0].x===150 && curve.points.at(-1).x===165;})()`))throw Error('Ctrl+L did not detach fitted points and patch their polygon');
await ctrlCommand('Z');
await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;c.pointEditor.clear();
    c.drawing.getShapes()[0].selected=true;return true;})()`);
await ctrlCommand('L');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes()[0];
    return c.drawing.getShapeCount()===1 && s.constructor.name==='BezierSpline' && s.points.length<61 && s.fillColor==='red';})()`))throw Error('Ctrl+L without selected points did not replace the whole path');
console.log('PASS: Ctrl+L selected-point curve fitting and undo');

await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses();c.pointEditor.clear();c.drawing.clearShapes();c.undoStack=[];c.redoStack=[];
    c.drawing.addShape(new S.Line(100,100,200,100,'blue',3));c.drawing.addShape(new S.Line(300,200,200.2,100,'red',2));return true;})()`);
await ctrlCommand('A');
if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapes().every(s=>s.selected)'))throw Error('Ctrl+A did not select all objects');
await ctrlCommand('J');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes()[0];return c.drawing.getShapeCount()===1&&s.constructor.name==='Polyline'&&s.points.length===3&&Math.abs(s.points[1].x-200.1)<1e-6&&s.strokeColor==='blue'&&c.undoStack.length===1;})()`))throw Error('Ctrl+J did not join/weld straight paths');
await evalPage('__skrybbleTestApp.drawingController.pointEditor.active=true;true');
await ctrlCommand('A');
if(!await evalPage('__skrybbleTestApp.drawingController.pointEditor.count()===3'))throw Error('Ctrl+A did not select polyline points');
await ctrlCommand('Z');
if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapeCount()===2'))throw Error('Join undo failed');
await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses();c.pointEditor.clear();c.drawing.clearShapes();
    for(const x of [100,250]){const s=new S.Spline([{x:x-20,y:80},{x,y:100},{x:x+40,y:140},{x:x+80,y:100},{x:x+100,y:80}],null,'blue',3);s.selected=true;c.drawing.addShape(s);}return true;})()`);
await ctrlCommand('J');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes()[0];return c.drawing.getShapeCount()===1&&s.constructor.name==='Spline'&&!!s.joinCorrections&&c.saveAs('/uploads/join.skrbl')&&c.openDrawingFile('/uploads/join.skrbl')&&!!c.drawing.getShapes()[0].joinCorrections;})()`))throw Error('Cardinal join/save/reopen failed');
console.log('PASS: Ctrl+A objects and points, Ctrl+J line welding and Cardinal joins, undo and save/reopen');

for(const [r2Name,r2Count] of [['t-pose.nested.pdgdrawing',666],['t-pose.ink.nested.pdgdrawing',217]]) {
    const r2Bytes=fs.readFileSync(path.join(__dirname,'fixtures',r2Name)).toString('base64');
    if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;FS.writeFile('/uploads/r2.pdgdrawing',Uint8Array.from(atob(${JSON.stringify(r2Bytes)}),ch=>ch.charCodeAt(0)));
        if(!c.openDrawingFile('/uploads/r2.pdgdrawing'))return false;const s=c.drawing.getShapes()[0];c.dismissMessage();c.selectAll();
        return s.constructor.name==='Group'&&s.children.length===${r2Count};})()`))throw Error('R2 import did not create an editable group: '+r2Name);
    await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17,modifiers:2});
    await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:10});
    await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'G',code:'KeyG',windowsVirtualKeyCode:71,modifiers:10});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'G',code:'KeyG',windowsVirtualKeyCode:71,modifiers:10});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:2});
    await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Control',code:'ControlLeft',windowsVirtualKeyCode:17});
    if(!await evalPage(`__skrybbleTestApp.drawingController.drawing.getShapeCount()===${r2Count}`))throw Error('Ctrl+Shift+G did not ungroup r2 artwork');
    await ctrlCommand('Z');
    if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapeCount()===1'))throw Error('R2 ungroup undo failed');
    if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;while(c.drawing.getShapes().some(s=>s.constructor.name==='Group')){c.selectAll();c.ungroupSelectedShapes();}
        const curve=c.drawing.getShapes().find(s=>s.constructor.name==='BezierSpline');if(!curve||c.drawing.getShapes().some(s=>s.constructor.name==='NativeDrawing'))return false;
        const x=curve.points[0].x;c.updateShapeEndpoint(curve,0,x+.5,curve.points[0].y);if(curve.points[0].x!==x+.5)return false;
        const before=c.drawing.exportShapes();return c.saveAs('/uploads/r2-edit.skrbl')&&c.openDrawingFile('/uploads/r2-edit.skrbl')&&c.drawing.exportShapes()===before;})()`))throw Error('R2 point editing or editable save/reopen failed');
}
console.log('PASS: nested t-pose full and ink editable import, Ctrl+Shift+G, undo, point editing and save/reopen');

const svgFull=fs.readFileSync(path.join(__dirname,'fixtures/t-pose.svg'),'utf8');
const svgInk=fs.readFileSync(path.join(__dirname,'fixtures/t-pose.ink.svg'),'utf8');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;FS.mkdirTree('/uploads');
    FS.writeFile('/uploads/figure.svg',${JSON.stringify(svgFull)});FS.writeFile('/uploads/figure.ink.svg',${JSON.stringify(svgInk)});
    if(!c.openDrawingFile('/uploads/figure.svg')||c.drawing.getShapeCount()!==380||c.importWarnings.length)return false;
    if(c.navigation.width!==1086||c.navigation.height!==1448||c.currentFilename!=='/uploads/figure.skrbl')return false;
    if(!c.activateImageTool('/uploads/figure.ink.svg')||c.drawing.getShapeCount()!==380)return false;
    c.dismissMessage();return true;})()`))throw Error('SVG Open/Place preparation failed');
await click(500,500);
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,s=c.drawing.getShapes().at(-1);return c.drawing.getShapeCount()===381&&s.constructor.name==='Group'&&s.children.length===25&&c.undoStack.length===1;})()`))throw Error('SVG placement did not create an editable group');
await ctrlCommand('Z');
if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapeCount()===380'))throw Error('SVG placement undo failed');
const svgComparison=await call('Runtime.evaluate',{awaitPromise:true,returnByValue:true,expression:`(async()=>{
    const c=__skrybbleTestApp.drawingController,w=272,h=362,reference=document.createElement('canvas');reference.width=w;reference.height=h;
    const ctx=reference.getContext('2d'),image=new Image(),url=URL.createObjectURL(new Blob([${JSON.stringify(svgFull)}],{type:'image/svg+xml'}));
    try{await new Promise((resolve,reject)=>{image.onload=resolve;image.onerror=reject;image.src=url;});ctx.drawImage(image,0,0,271.5,362);}finally{URL.revokeObjectURL(url);}
    const pixels=ctx.getImageData(0,0,w,h).data,port=pdg.gfx.createOffscreenPort(new pdg.Rect(w,h));let interior=0,matched=0;
    try{for(const shape of c.drawing.getShapes())port.drawDrawing(shape.getArtwork(.25),new pdg.Point(0,0),new pdg.Attributes().setTransform([.25,0,0,0,.25,0,0,0,1]));
        const native=new pdg.Image(port);
        for(let y=2;y<h-2;y+=2)for(let x=2;x<w-2;x+=2){const i=(y*w+x)*4;if(pixels[i+3]<250)continue;
            if([i-8,i+8,i-w*8,i+w*8].some(j=>[0,1,2,3].some(k=>Math.abs(pixels[i+k]-pixels[j+k])>8)))continue;
            interior++;const p=native.getPixel(x,y);if(Math.abs(p.red*255-pixels[i])<25&&Math.abs(p.green*255-pixels[i+1])<25&&Math.abs(p.blue*255-pixels[i+2])<25&&p.alpha>.9)matched++;
        }
    }finally{pdg.gfx.closeGraphicsPort(port);}return {interior,agreement:matched/interior};})()`});
if(svgComparison.exceptionDetails)throw Error(svgComparison.exceptionDetails.exception?.description||'SVG comparison failed');
const svgMetrics=svgComparison.result.value;
if(svgMetrics.interior<1000||svgMetrics.agreement<.98)throw Error('SVG rendering differs from the browser reference: '+JSON.stringify(svgMetrics));
console.log('PASS: SVG editable Open, grouped Place, undo and browser-reference rendering '+JSON.stringify(svgMetrics));

const svgPaint='<svg width="300" height="150"><defs><linearGradient id="g"><stop stop-color="red"/><stop offset="1" stop-color="blue"/></linearGradient></defs><rect x="10" y="10" width="100" height="100" fill="url(#g)"/><text x="130" y="80" font-family="Arial" font-size="24" fill="url(#g)">SVG text</text><rect x="200" y="10" width="50" height="30" fill="blue" style="mix-blend-mode:screen"/><image href="missing.png"/></svg>';
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;FS.writeFile('/uploads/paint.svg',${JSON.stringify(svgPaint)});
    if(!c.openDrawingFile('/uploads/paint.svg')||!c.saveMessage.includes('<image>'))return false;
    const shapes=c.drawing.getShapes();if(shapes.length!==3||shapes[1].text!=='SVG text'||!shapes[1].fillGradient||shapes[2].blendMode!=='Screen')return false;
    const port=pdg.gfx.createOffscreenPort(new pdg.Rect(300,150));try{for(const s of shapes)s.draw(port);const image=new pdg.Image(port);if(image.getPixel(20,50).red<.8||image.getPixel(100,50).blue<.8)return false;}finally{pdg.gfx.closeGraphicsPort(port);}
    c.dismissMessage();return c.saveAs('/uploads/paint.skrbl')&&c.openDrawingFile('/uploads/paint.skrbl')&&!!c.drawing.getShapes()[1].fillGradient;})()`))throw Error('SVG text, gradients, blend modes, warnings or editable save/reopen failed');
console.log('PASS: SVG text, gradients, blend modes, unsupported-feature reporting and editable save/reopen');

const inkFixture=JSON.parse(fs.readFileSync(path.join(__dirname,'fixtures/t-pose.ink-network.json'),'utf8'));
await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses(),fixture=${JSON.stringify(inkFixture)};
    c.pointEditor.clear();c.drawing.clearShapes();c.undoStack=[];c.redoStack=[];c.navigation.setCanvas(...fixture.canvas);
    c.toolManager.setTool('select');const shape=new S.Polygon(fixture.points.map(([x,y])=>({x,y})),fixture.fillColor,null,0);
    shape.selected=true;c.drawing.addShape(shape);return true;})()`);
if(process.env.SKRYBBLE_INK_SOURCE_SCREENSHOT) {
    await evalPage('__skrybbleTestApp.drawingController.drawing.getShapes()[0].selected=false;true');
    fs.writeFileSync(process.env.SKRYBBLE_INK_SOURCE_SCREENSHOT,Buffer.from(await shot(),'base64'));
    await evalPage('__skrybbleTestApp.drawingController.drawing.getShapes()[0].selected=true;true');
}
await ctrlCommand('L');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,curves=c.drawing.getShapes();
    const strokes=curves.filter(s=>s.constructor.name==='BezierSpline'),fills=curves.filter(s=>s.constructor.name==='Polygon');
    return c.undoStack.length===1 && strokes.length>10 && fills.length>0 && strokes.every(s=>s.points.length>=2 && s.fillColor===null && s.strokeColor==='#202020' && s.strokeWidth>0) &&
        fills.every(s=>s.fillColor==='#202020' && s.strokeWidth===0) && strokes.reduce((sum,s)=>sum+s.points.length,0)<2812.5;})()`))throw Error('Ctrl+L did not recover qualifying centerlines and preserve rejected ink regions');
await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController;c.pointEditor.clear();c.drawing.getShapes().forEach(s=>s.selected=false);return true;})()`);
const inkPreview=await shot();
if(process.env.SKRYBBLE_INK_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_INK_SCREENSHOT,Buffer.from(inkPreview,'base64'));
await ctrlCommand('Z');
if(!await evalPage('__skrybbleTestApp.drawingController.drawing.getShapeCount()===1 && __skrybbleTestApp.drawingController.drawing.getShapes()[0].points.length===5625'))throw Error('Ink tracing undo did not restore the original polygon');
console.log('PASS: t-pose ink centerline conversion, inferred widths, render and undo');

const badRibbon=fs.readFileSync(path.join(__dirname,'fixtures/bad-ribbon.pdgdrawing')).toString('base64');
await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,bytes=Uint8Array.from(atob(${JSON.stringify(badRibbon)}),ch=>ch.charCodeAt(0));
    FS.mkdirTree('/uploads');FS.writeFile('/uploads/bad-ribbon.pdgdrawing',bytes);
    c.pointEditor.clear();c.openDrawingFile('/uploads/bad-ribbon.pdgdrawing');c.dismissMessage();
    const shapes=c.drawing.getShapes(),ribbon=shapes.find(s=>s.points?.length===764);
    shapes.forEach(s=>s.selected=s===ribbon);window.badRibbonJunk=shapes.filter(s=>s!==ribbon);
    window.badRibbonBefore=JSON.stringify(shapes.map(s=>c.drawing.serializeShape(s)));
    c.toolManager.setSmoothnessLevel(4);return true;})()`);
await ctrlCommand('L');
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,shapes=c.drawing.getShapes(),curves=shapes.filter(s=>s.constructor.name==='BezierSpline');
    return curves.length>=3 && curves.some(s=>s.points.length===2) && window.badRibbonJunk.every(s=>shapes.includes(s)) &&
        shapes.filter(s=>s.constructor.name==='Polygon').length>window.badRibbonJunk.length && c.undoStack.length===1;})()`))throw Error('Bad ribbon did not convert at high smoothness while keeping junk filled');
await ctrlCommand('Z');
if(!await evalPage('JSON.stringify(__skrybbleTestApp.drawingController.drawing.getShapes().map(s=>__skrybbleTestApp.drawingController.drawing.serializeShape(s)))===window.badRibbonBefore'))throw Error('Bad ribbon undo did not restore the original artwork');
console.log('PASS: bad-ribbon at maximum smoothness, two-anchor strokes, retained junk and undo');

const alphaPoint=JSON.parse(await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses();
    c.pointEditor.clear();c.drawing.clearShapes();c.undoStack=[];c.redoStack=[];c.navigation.setCanvas(600,400);
    c.drawing.addShape(new S.Rectangle(100,80,400,220,'blue',null,0));
    const poly=new S.Polygon([{x:200,y:100},{x:350,y:100},{x:350,y:250},{x:200,y:250}],'red',null,0);
    poly.selected=true;c.drawing.addShape(poly);c.openColorPicker('fillcolor');
    const slider=c.colorPickerController.alphaSlider.getViewArea(),area=c.port.getDrawingArea(),r=document.querySelector('canvas').getBoundingClientRect();
    return JSON.stringify({x:r.left+(slider.centerPoint().x-area.left)*r.width/area.width(),
        y:r.top+(slider.centerPoint().y-area.top)*r.height/area.height()});})()`));
await clickAt(alphaPoint);
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,color=c.drawing.getShapes()[1].fillColor;
    window.polygonAlpha=typeof color==='string' && color.length===9?parseInt(color.slice(7),16)/255:1;
    return Math.abs(window.polygonAlpha-.5)<.01;})()`))throw Error('Alpha slider discarded polygon transparency: '+await evalPage('JSON.stringify({color:__skrybbleTestApp.drawingController.drawing.getShapes()[1].fillColor,current:__skrybbleTestApp.drawingController.colorPickerController?.currentColor})'));
await key('\r','Enter',13);await shot();
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,port=pdg.gfx.createOffscreenPort(c.port.getDrawingArea());
    try {c.backgroundView.drawSelf(port,0);const v=c.navigation.toView(new pdg.Point(270,170)),pixel=new pdg.Image(port).getPixel(Math.round(v.x),Math.round(v.y));
        return !c.colorPickerController && Math.abs(pixel.red-window.polygonAlpha)<.02 && Math.abs(pixel.blue-(1-window.polygonAlpha))<.02;
    } finally {pdg.gfx.closeGraphicsPort(port);}})()`))throw Error('Polygon transparency was not rendered after accepting picker');
await evalPage('__skrybbleTestApp.drawingController.openColorPicker("fillcolor");true');
if(!await evalPage('Math.abs(__skrybbleTestApp.drawingController.colorPickerController.currentColor.a-window.polygonAlpha)<.001'))throw Error('Reopened alpha picker lost polygon transparency');
await evalPage('__skrybbleTestApp.drawingController.colorPickerController.cancel();true');
console.log('PASS: alpha slider, translucent polygon rendering, accept, reopen and cancel');


// Bone authoring uses real pointer and keyboard input in the browser runtime.
const bonePoints=JSON.parse(await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,S=c.drawing.getShapeClasses();
    c.pointEditor.clear();c.drawing.clearShapes();c.undoStack=[];c.redoStack=[];c.navigation.setCanvas(600,400);
    const artwork=new S.Rectangle(100,100,80,30,'#ef4444',null,0);artwork.selected=true;c.drawing.addShape(artwork);
    const area=c.port.getDrawingArea(),rect=document.querySelector('canvas').getBoundingClientRect();
    const screen=p=>{const v=c.navigation.toView(new pdg.Point(p));return {x:rect.left+(v.x-area.left)*rect.width/area.width(),y:rect.top+(v.y-area.top)*rect.height/area.height()};};
    return JSON.stringify({root:screen({x:100,y:100}),tip:screen({x:300,y:100}),middle:screen({x:200,y:100}),child:screen({x:200,y:240})});})()`));
await key('b','KeyB',66);
const boneDrag=async(start,end)=>{
    await call('Input.dispatchMouseEvent',{type:'mousePressed',...start,button:'left',clickCount:1});
    await call('Input.dispatchMouseEvent',{type:'mouseMoved',...end,button:'left',buttons:1});
    await call('Input.dispatchMouseEvent',{type:'mouseReleased',...end,button:'left',clickCount:1});
};
await boneDrag(bonePoints.root,bonePoints.tip);await boneDrag(bonePoints.middle,bonePoints.child);
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,b=c.drawing.boneEditor;
    return b.asset.getBoneCount()===2 && b.asset.getBoneDefinition('bone1').parent==='root' &&
        c.drawing.getShapes()[0].rigBone==='root' && c.textEdit?.boneName==='bone1';})()`))throw Error('Bone authoring or inline name editor failed');
for(const character of 'forearm')await key(character,'Key'+character.toUpperCase(),character.toUpperCase().charCodeAt(0));
await key('\r','Enter',13);
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,b=c.drawing.boneEditor;
    if(c.textEdit || !b.asset.getBoneNames().includes('forearm'))return false;
    const stream=b.snapshot();b.restore(stream);
    const sprite=b.getSprite();
    return sprite.getPartCount()===3 && b.asset.getBoneDefinition('forearm').parent==='root' &&
        c.toolPaletteView.constructor && c.toolPaletteView.clickableParts.length===Object.keys(c.toolManager.constructor.TOOLS).length;
})()`))throw Error('Bone rename or native rig round trip failed: '+await evalPage(`JSON.stringify({edit:__skrybbleTestApp.drawingController.textEdit?.shape.text,names:__skrybbleTestApp.drawingController.drawing.boneEditor.asset.getBoneNames(),parts:__skrybbleTestApp.drawingController.drawing.boneEditor.getSprite().getPartCount()})`));
await key('v','KeyV',86);
const ikTarget=JSON.parse(await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,area=c.port.getDrawingArea(),r=document.querySelector('canvas').getBoundingClientRect(),v=c.navigation.toView(new pdg.Point(100,200));return JSON.stringify({x:r.left+(v.x-area.left)*r.width/area.width(),y:r.top+(v.y-area.top)*r.height/area.height()});})()`));
await call('Input.dispatchMouseEvent',{type:'mousePressed',...bonePoints.middle,button:'left',clickCount:1});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',...ikTarget,button:'left',buttons:1});
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,e=c.drawing.boneEditor,p=e.gesture?.preview;
    return p && Math.abs(p[0].tip.x-100)<2 && Math.abs(p[0].tip.y-300)<2 &&
        Math.abs(p[1].root.y-200)<2 && Math.abs(e.bones[0].tip.x-300)<2 &&
        Math.abs(e.getShapesForDisplay()[0].getCenterPoint().x-85)<2;
})()`))throw Error('Immediate-parent IK or artwork preview failed: '+await evalPage(`JSON.stringify({tool:__skrybbleTestApp.drawingController.toolManager.currentTool,preview:__skrybbleTestApp.drawingController.drawing.boneEditor.gesture?.preview,bones:__skrybbleTestApp.drawingController.drawing.boneEditor.bones,art:__skrybbleTestApp.drawingController.drawing.boneEditor.getShapesForDisplay()[0].getCenterPoint()})`));
await shot();
await call('Input.dispatchMouseEvent',{type:'mouseReleased',...ikTarget,button:'left',clickCount:1});
if(!await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,e=c.drawing.boneEditor;
    return !e.gesture && Math.abs(e.bones[1].root.y-200)<2 && Math.abs(c.drawing.getShapes()[0].getCenterPoint().x-85)<2;
})()`))throw Error('IK commit did not match preview');
console.log('PASS: immediate-parent IK and attached artwork preview/commit');
const slide=JSON.parse(await evalPage(`(()=>{const c=__skrybbleTestApp.drawingController,e=c.drawing.boneEditor,r=document.querySelector('canvas').getBoundingClientRect(),area=c.port.getDrawingArea();
    const start=e.bones[1].root,end={x:start.x+40,y:start.y+40};c._boneSlideStart=JSON.parse(JSON.stringify(e.bones));
    const screen=p=>{const v=c.navigation.toView(p);return {x:r.left+(v.x-area.left)*r.width/area.width(),y:r.top+(v.y-area.top)*r.height/area.height()};};
    return JSON.stringify({start:screen(start),end:screen(end)});})()`));
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});
await call('Input.dispatchMouseEvent',{type:'mousePressed',...slide.start,button:'left',clickCount:1,modifiers:8});
await call('Input.dispatchMouseEvent',{type:'mouseMoved',...slide.end,button:'left',buttons:1,modifiers:8});
const slideCorrect=`(()=>{const c=__skrybbleTestApp.drawingController,p=c.drawing.boneEditor.gesture?.preview,b=c._boneSlideStart;return p && Math.abs(p[0].tip.x-b[0].tip.x)<.01 && Math.abs(p[1].root.y-b[1].root.y-40)<2;})()`;
if(!await evalPage(slideCorrect))throw Error('Shift did not slide the attachment along its parent');
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
if(await evalPage(slideCorrect))throw Error('Stationary Shift release did not restore IK');
await call('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16,modifiers:8});
if(!await evalPage(slideCorrect))throw Error('Stationary Shift press did not restore sliding');
await call('Input.dispatchMouseEvent',{type:'mouseReleased',...slide.end,button:'left',clickCount:1,modifiers:8});
await call('Input.dispatchKeyEvent',{type:'keyUp',key:'Shift',code:'ShiftLeft',windowsVirtualKeyCode:16});
console.log('PASS: Shift attachment slide and stationary modifier transitions');
await shot();
if(process.env.SKRYBBLE_BONES_SCREENSHOT)fs.writeFileSync(process.env.SKRYBBLE_BONES_SCREENSHOT,Buffer.from(await shot(),'base64'));
console.log('PASS: Bone shortcut, midpoint child creation, artwork binding, inline naming and native rig round trip');

await shot();if(errors.length)throw Error(errors.join('\n'));
if(process.env.SKRYBBLE_SCREENSHOT) fs.writeFileSync(process.env.SKRYBBLE_SCREENSHOT,Buffer.from(pan,'base64'));
console.log('PASS: browser startup, drawing, text caret editing, font picker, Illustrator shortcuts, unmodified wheel zoom, magnifier and contextual cursors, Pen shortcut, keyboard zoom, wide strokes, stationary Shift transitions, pan including a fully visible page, picker, freehand handle alignment, Escape recovery, window-sized help, and no runtime errors');

})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{chrome.kill();server.close();setTimeout(()=>{fs.rmSync(profile,{recursive:true,force:true});process.exit(process.exitCode||0);},1000);});
