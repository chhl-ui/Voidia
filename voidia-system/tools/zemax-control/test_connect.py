"""测试 Zemax 连接"""

import clr
import System
from System import Reflection

zos_path = r"D:\Program Files\ANSYS Inc\v261\Zemax OpticStudio"
assembly = Reflection.Assembly.LoadFrom(zos_path + "\\ZOSAPI.dll")
conn = assembly.GetType("ZOSAPI.ZOSAPI_Connection")
print("Conn type:", conn)
print("Creating instance...")
app = System.Activator.CreateInstance(conn).CreateNewApplication()
print("App created:", app)
props = app.GetType().GetProperties()
for p in props:
    try:
        val = p.GetValue(app)
        print(p.Name, "=", val)
    except Exception as e:
        print(p.Name, "ERROR:", e)
