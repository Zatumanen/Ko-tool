import {test,expect} from '@playwright/test';

const audioRuntime = /\/js\/audio\/independent\/(?:engine\.js|src\.js|src\.wasm)$/;

test('opens without fetching the audio runtime and converts using the standalone WASM',async({page})=>{
  const fetched=[];
  page.on('request',request=>{
    const {pathname}=new URL(request.url());
    if(audioRuntime.test(pathname))fetched.push(pathname);
  });
  await page.goto('/');
  await expect(page.locator('#main-window')).toBeVisible();
  expect(fetched).toEqual([]);

  const pcm=await page.evaluate(async()=>{
    const {resampleReferenceAudioData}=await import('/js/audio/audioEngine.js');
    const signal=new Float32Array(65);
    signal.set([1.4,-1.2,0.5,-0.3,0.6,0,0.7,-0.5]);
    const bytes=await resampleReferenceAudioData(signal.buffer,{
      sourceSampleRate:96000,targetSampleRate:46875,channels:1
    });
    return Array.from(new Int16Array(bytes.buffer));
  });
  expect(pcm).toEqual([
    11309,-7587,12581,4021,-4244,1484,-930,716,-610,545,-501,465,-435,406,-379,352,
    -326,298,-272,245,-220,193,-169,143,-121,97,-77,56,-38,20,-5
  ]);
  expect(fetched.filter(file=>file.endsWith('.wasm'))).toEqual(['/js/audio/independent/src.wasm']);
});

test('cancelling during SRC exports nothing and a failed WASM fetch can be retried',async({page})=>{
  let fail=true;
  await page.route('**/src.wasm*',route=>fail?route.fulfill({status:503}):route.continue());
  await page.goto('/');
  const result=await page.evaluate(async()=>{
    const {processAudioInputs}=await import('/js/audio/processor.js');
    const {writeWav}=await import('/js/audio/independent/wav.js');
    const file=new File([writeWav({channels:1,sample_rate:48000,format:'s16'},
      new Uint8Array(9600))],'test.wav',{type:'audio/wav'});
    window.consumeAudio=async cancel=>{
      let exports=0,error;
      try{
        for await (const row of processAudioInputs([file],{fidelity:'hi'},cancel)) {
          if(row.result.blob.size)exports++;
        }
      }catch(cause){
        error={name:cause.name,message:cause.message};
      }
      return {exports,error};
    };
    return window.consumeAudio();
  });
  expect(result).toEqual({exports:0,error:{name:'Error',message:'Could not load the audio resampler.'}});
  fail=false;
  const cancellations=await page.evaluate(async()=>{
    const output=[];
    for(let i=0;i<10;i++){
      let cancel=false;
      const result=await window.consumeAudio({
        shouldCancel:()=>cancel,progress:(_p,stage)=>{if(stage.startsWith('Normalize'))cancel=true;}
      });
      output.push(result);
    }
    return output;
  });
  expect(cancellations).toEqual(Array.from({length:10},()=>({
    exports:0,error:{name:'AbortError',message:'Processing cancelled'}
  })));
  expect(await page.evaluate(()=>window.consumeAudio())).toEqual({exports:1,error:undefined});
});
