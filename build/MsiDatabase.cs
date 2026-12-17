using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

namespace TwinPackaging {
    public sealed class Database : IDisposable {
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiOpenDatabaseW(string path, IntPtr mode,out uint handle);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiDatabaseOpenViewW(uint db,string sql,out uint view);
        [DllImport("msi.dll")] static extern uint MsiViewExecute(uint view,uint record);
        [DllImport("msi.dll")] static extern uint MsiViewFetch(uint view,out uint record);
        [DllImport("msi.dll")] static extern uint MsiCloseHandle(uint handle);
        [DllImport("msi.dll")] static extern uint MsiCreateRecord(uint fields);
        [DllImport("msi.dll")] static extern uint MsiRecordGetFieldCount(uint record);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiRecordSetStringW(uint record,uint field,string value);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiRecordGetStringW(uint record,uint field,StringBuilder value,ref uint size);
        [DllImport("msi.dll")] static extern uint MsiRecordSetInteger(uint record,uint field,int value);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiRecordSetStreamW(uint record,uint field,string path);
        [DllImport("msi.dll")] static extern uint MsiRecordReadStream(uint record,uint field,byte[] bytes,ref uint count);
        [DllImport("msi.dll")] static extern uint MsiDatabaseCommit(uint db);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiGetSummaryInformationW(uint db,string path,uint count,out uint summary);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiSummaryInfoSetPropertyW(uint summary,uint id,uint kind,int number,IntPtr time,string value);
        [DllImport("msi.dll")] static extern uint MsiSummaryInfoPersist(uint summary);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiGetFileVersionW(string path,StringBuilder version,ref uint vs,StringBuilder lang,ref uint ls);

        [DllImport("msi.dll")] static extern uint MsiSummaryInfoGetPropertyCount(uint info,out uint count);
        [DllImport("msi.dll",CharSet=CharSet.Unicode)] static extern uint MsiSummaryInfoGetPropertyW(uint info,uint id,out uint kind,out int number,out long time,StringBuilder text,ref uint length);
        public Dictionary<int,string> ReadSummary() {
            uint info;Check(MsiGetSummaryInformationW(db,null,0,out info),"open read-only summary");
            try {
                uint count;Check(MsiSummaryInfoGetPropertyCount(info,out count),"summary count");
                var result=new Dictionary<int,string>();
                for(uint id=1;id<=19;id++) {
                    var text=new StringBuilder(2048); uint kind,length=2048;int number;long time;
                    Check(MsiSummaryInfoGetPropertyW(info,id,out kind,out number,out time,text,ref length),"read summary");
                    if(kind==0)continue;
                    if(kind==30)result.Add((int)id,"text/"+text.ToString());
                    else if(kind==3)result.Add((int)id,"int/"+number);
                    else throw new InvalidDataException("Unexpected summary property type at "+id);
                }
                if(count!=result.Count)throw new InvalidDataException("Unexpected summary property count");
                return result;
            } finally{MsiCloseHandle(info);}
        }
        [StructLayout(LayoutKind.Sequential)]
        struct FileIdentity {
            public uint Attributes;
            public System.Runtime.InteropServices.ComTypes.FILETIME Creation,Access,Write;
            public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
        static extern uint GetFinalPathNameByHandleW(Microsoft.Win32.SafeHandles.SafeFileHandle file,StringBuilder path,uint size,uint flags);
        [DllImport("kernel32.dll",SetLastError=true)]
        static extern bool GetFileInformationByHandle(Microsoft.Win32.SafeHandles.SafeFileHandle file,out FileIdentity identity);

        // Inspect the exact file handle that supplies the cabinet bytes. A changed
        // junction, short-name alias or second hard link must not redirect a source.
        public static void StageFile(string root,string relative,string destination) {
            string prefix=Path.GetFullPath(root).TrimEnd('\\')+"\\";
            string expected=Path.GetFullPath(Path.Combine(prefix,relative.Replace('/','\\')));
            if(!expected.StartsWith(prefix,StringComparison.OrdinalIgnoreCase) ||
                !String.Equals(expected.Substring(prefix.Length).Replace('\\','/'),relative,StringComparison.Ordinal))
                throw new IOException("Source is not a canonical member of the staging directory");
            using(var source=new FileStream(expected,FileMode.Open,FileAccess.Read,FileShare.Read)) {
                var path=new StringBuilder(32768);
                uint n=GetFinalPathNameByHandleW(source.SafeFileHandle,path,(uint)path.Capacity,0);
                string actual=path.ToString();
                if(n==0 || n>=path.Capacity || !actual.StartsWith(@"\\?\",StringComparison.Ordinal))
                    throw new IOException("Cannot verify staged file identity");
                actual=actual.Substring(4);
                FileIdentity identity;
                if(!actual.StartsWith(prefix,StringComparison.OrdinalIgnoreCase) ||
                   !String.Equals(actual.Substring(prefix.Length),expected.Substring(prefix.Length),StringComparison.Ordinal) ||
                   !GetFileInformationByHandle(source.SafeFileHandle,out identity) || identity.Links!=1)
                    throw new IOException("Indirect staged file identity");
                using(var copy=new FileStream(destination,FileMode.CreateNew,FileAccess.Write,FileShare.None))
                    source.CopyTo(copy);
            }
        }

        uint db;
        public Database(string path,bool create) { Check(MsiOpenDatabaseW(path,new IntPtr(create?3:0),out db),"open database"); }
        public void Dispose(){if(db!=0){MsiCloseHandle(db);db=0;}}
        static void Check(uint code,string step){if(code!=0)throw new IOException(step+" failed with MSI "+code);}
        public void Commit(){Check(MsiDatabaseCommit(db),"commit");}
        public static string[] VersionOf(string path) {
            var version=new StringBuilder(256); var lang=new StringBuilder(512);
            uint vs=256,ls=512;
            uint code=MsiGetFileVersionW(path,version,ref vs,lang,ref ls);
            if(code==1006 || code==1812 || code==1813)return new string[]{null,null};
            Check(code,"file version");return new string[]{version.ToString(),lang.ToString()};
        }
        public void Summary(string packageCode) {
            uint h; Check(MsiGetSummaryInformationW(db,null,10,out h),"open summary");
            try {
                foreach(var kv in new Dictionary<uint,string>{{2,"Installation Database"},{3,"Sentionce Twin Engineering"},{4,"Sentionce"},{7,"x64;1033"},{9,packageCode}})
                    Check(MsiSummaryInfoSetPropertyW(h,kv.Key,30,0,IntPtr.Zero,kv.Value),"summary text");
                foreach(var kv in new Dictionary<uint,int>{{14,500},{15,2},{19,2}})
                    Check(MsiSummaryInfoSetPropertyW(h,kv.Key,3,kv.Value,IntPtr.Zero,null),"summary integer");
                Check(MsiSummaryInfoPersist(h),"save summary");
            } finally {MsiCloseHandle(h);}
        }
        uint Open(string sql) {uint view;Check(MsiDatabaseOpenViewW(db,sql,out view),sql);return view;}
        public void Execute(string sql,object[] values) {
            uint view=Open(sql), rec=0;
            try {
                if(values.Length>0) {
                    rec=MsiCreateRecord((uint)values.Length);
                    for(int i=0;i<values.Length;i++) {
                        object value=values[i];uint index=(uint)i+1;
                        if(value==null)continue;
                        if(value is int n) Check(MsiRecordSetInteger(rec,index,n),"number");
                        else if(value is FileInfo file) Check(MsiRecordSetStreamW(rec,index,file.FullName),"stream");
                        else Check(MsiRecordSetStringW(rec,index,(string)value),"text");
                    }
                }
                Check(MsiViewExecute(view,rec),sql);
            } finally {if(rec!=0)MsiCloseHandle(rec);MsiCloseHandle(view);}
        }
        public List<string[]> Rows(string sql) {
            uint view=Open(sql);var rows=new List<string[]>();
            try {
                Check(MsiViewExecute(view,0),sql);
                while(true) {
                    uint record,rc=MsiViewFetch(view,out record);if(rc==259)break;Check(rc,"fetch");
                    try {
                        var fields=new string[MsiRecordGetFieldCount(record)];
                        for(uint i=0;i<fields.Length;i++) {
                            var s=new StringBuilder(2048);uint size=2048;
                            Check(MsiRecordGetStringW(record,i+1,s,ref size),"field");fields[i]=s.ToString();
                        }
                        rows.Add(fields);
                    } finally{MsiCloseHandle(record);}
                }
            } finally{MsiCloseHandle(view);}
            return rows;
        }
        public void Extract(string name,string output) {
            uint view=Open("SELECT `Data` FROM `_Streams` WHERE `Name`=?"),key=MsiCreateRecord(1),row=0;
            try {
                Check(MsiRecordSetStringW(key,1,name),"name");Check(MsiViewExecute(view,key),"select stream");
                Check(MsiViewFetch(view,out row),"fetch stream");
                using(var dest=new FileStream(output,FileMode.CreateNew,FileAccess.Write)) {
                    var bytes=new byte[65536];while(true) {
                        uint n=(uint)bytes.Length;Check(MsiRecordReadStream(row,1,bytes,ref n),"read stream");
                        if(n==0)break;dest.Write(bytes,0,(int)n);
                    }
                }
            } finally{if(row!=0)MsiCloseHandle(row);MsiCloseHandle(key);MsiCloseHandle(view);}
        }
    }
}