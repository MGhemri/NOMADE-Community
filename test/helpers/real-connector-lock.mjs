// The real connector has a fixed listener and database identity. A connection-scoped
// MariaDB advisory lock serializes all fixtures using the disposable test server;
// the lock is automatically released when the admin connection closes.
export async function lockRealConnector(admin){
 try{
  const [result]=await admin.query("SELECT GET_LOCK('nomade-test-real-connector',120) AS acquired");
  if(result?.acquired!==1&&result?.acquired!==1n)throw Error('Could not reserve disposable connector fixture');
 }catch(error){await admin.end().catch(()=>{});throw error;}
}
