import test from 'node:test';
import assert from 'node:assert/strict';
import {createSampleDeleteController} from '../js/ep133/ui/sampleDeleteController.js';
function fixture(stage){
  let epoch='A',release,waiting;
  const entered=new Promise(resolve=>{waiting=resolve;});
  const pause=()=>new Promise(resolve=>{release=resolve;waiting();});
  const touched=[];
  const slot={id:7,file:{size:9,name:'kick'},meta:{name:'kick',crc:123},node:{fileType:'file',isDeletable:true},verification:{file:'verified',metadata:'verified'}};
  const controller=createSampleDeleteController({
    sampleStore:{getSlot:()=>slot,removeFile(){},countOccupied:()=>0},
    getSoundsParentId:()=>3,getSoundsMetadata:()=>null,
    isConnected:()=>true,isSynchronized:()=>true,hasPendingPropertyWrites:()=>false,
    confirmAction:async(message)=>stage==='confirm'||(stage==='referenced'&&message.startsWith('WARNING:'))?pause():true,
    withFileTransaction:async(label,op)=>{
      if(stage==='referenced')await op.sampleDependencyGuard.confirmReferencedDelete([{slot:7,references:[{project:1,group:'a',pad:1}]}]);
      return op({
        getFileInfo:async()=>({nodeId:7,parentId:3,fileName:'kick',fileSize:9,flags:0x15}),
        getFileMetadata:async()=>{if(stage==='read')await pause();return slot.meta;},
        deleteFile:async(id,options)=>{if(!options.canDispatchObservedCopyRollback())throw Error('veto');touched.push([epoch,id]);}
      });
    },
    captureBatchSession:()=>epoch,getDeviceSessionToken:()=>epoch,
    assertBatchSession:token=>{if(token!==epoch)throw new Error('Session changed');},
    setMutating(){},setGlobalProgress(){},hideGlobalProgress(){},waitForMetadataUpdate(){},
    syncMetadataAfterMutation(){},assertSlotsDeleted(){},renderDeviceStats(){},readDevice(){},logTechnical(){}
  });
  return {entered,touched,advance(){epoch='B';release(true);},run:()=>controller.deleteSamples([slot])};
}
for(const stage of ['confirm','referenced','read'])test('DELETE submitted before '+stage+' cannot touch a replacement EP',async()=>{
  const f=fixture(stage);
  const p=f.run();
  await f.entered;
  f.advance();
  await Promise.allSettled([p]);
  assert.deepEqual(f.touched,[]);
  await assert.rejects(p,/Session changed/);
});

test('same-session confirmed delete still reaches the original slot',async()=>{
  const f=fixture('same');
  assert.equal(await f.run(),true);
  assert.deepEqual(f.touched,[['A',7]]);
});
