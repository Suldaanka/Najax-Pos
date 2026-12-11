export const browserStore: {read(key:string):Promise<any>;write(key:string,value:any,expectedRevision:number|null):Promise<void>;lock<T>(key:string,work:()=>Promise<T>):Promise<T>};
