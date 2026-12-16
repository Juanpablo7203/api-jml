import { Router } from 'express';
import { getGesPool, getCompanyPool, query, withTransaction } from '../db/index.js';
import { responseJson } from '../utils/response.js';
import { verificarToken } from '../middleware/auth.js';
import jwt from 'jsonwebtoken';

const router = Router();

router.post('/api/logins', async (req, res) => {

  const passphrase = req.query.passphrase;
  //const { jwt_secrets } = req.body;

  // Aquí debes validar usuario/password
  // contra tu BD o sistema de autenticación.

  if (passphrase !== process.env.JWT_SECRET) {
    return res.status(401).json({
      exito: false,
      mensaje: 'passphrase  incorrecta',
    });
  }

  const token = jwt.sign(
    {
      servicio: 'api-pedidos'
    },
    process.env.JWT_SECRET,
    {
      expiresIn: '14d',
    }
  );

  return res.json({
    exito: true,
    token,
  });
});

router.get(
  '/api/pedido{/:numpedido/:sucursal}', 
  verificarToken,
  async (req, res) => {
    const { numpedido, sucursal } = req.params

     if(!numpedido || !sucursal){
        return res.status(400).json({
            exito: false,
            mensaje: 'folio y sucursal son obligatorios',
        });
    }

  try {

      const rows = await query(
          getCompanyPool('043', 1),
          'SELECT CODIGOSUC, FECHA, productos.codbar_producto AS CODIGO_BARRA,  productos.codigo_producto AS SKU, CANTIDAD, UNIDAD, DETALLE, ORDENDET, productos.UBICACION, SALCANDESP \
           FROM Nota_ped_det LEFT JOIN productos ON Nota_ped_det.codigo = productos.codigo_producto \
           WHERE folio = $1 and codigosuc=$2 and SALCANDESP<>0 order by ubicacion asc',
          [numpedido, sucursal],
          );

      return responseJson(res, 200, 'ok', {
        exito: true,
        mensaje: "documento encontrado",
        count: rows.length,
        rows,
      });
  } catch (error) {
    return responseJson(res, 503, 'Error al consultar la base', {
      exito: false,
      mensaje:  error.message,
      code: error.code,
    });
  }
});


router.get(
  '/api/loadpassalto', 
  verificarToken,
  async (req, res) => {
  const nombre = 'PassClaveZebra';

  try {

      const rows = await query(
          getCompanyPool('043',  1),
          'SELECT VALORTEXT \
           FROM CONFIGURA \
           WHERE trim(Campo) = $1 ',
          [nombre],
          );

      return responseJson(res, 200, 'ok', {
        exito: true,
        mensaje: "valor encontrado",
        count: rows.length,
        rows,
      });
  } catch (error) {
    return responseJson(res, 503, 'Error al consultar la base', {
      exito: false,
      mensaje:  error.message,
      code: error.code,
    });
  }
});


router.post(
  '/api/confirma/:numpedido/:sucursal',
  verificarToken,
  async (req, res) => {

    const { numpedido, sucursal } = req.params;

    // Recibir datos del body
    const { usuario, codusu, datos } = req.body;

    // ==========================================
    // 1. VALIDACIONES
    // ==========================================

    if (!numpedido || !sucursal) {
      return res.status(400).json({
        exito: false,
        mensaje: 'Folio y sucursal son obligatorios'
      });
    }

    if (!usuario || !codusu) {
      return res.status(400).json({
        exito: false,
        mensaje: 'Usuario y código de usuario son obligatorios'
      });
    }

    if (usuario.length > 50 || codusu.length > 10) {
      return res.status(400).json({
        exito: false,
        mensaje: 'Usuario o código de usuario exceden el largo permitido'
      });
    }

    if (!Array.isArray(datos) || datos.length === 0) {
      return res.status(400).json({
        exito: false,
        mensaje: 'Debe enviar al menos un producto'
      });
    }

    // Validar productos
    for (const item of datos) {

      if (!item.codigo || item.cantidad === undefined) {
        return res.status(400).json({
          exito: false,
          mensaje: 'Cada elemento debe contener codigo y cantidad'
        });
      }

      if (
        !Number.isFinite(Number(item.cantidad)) ||
        Number(item.cantidad) <= 0
      ) {
        return res.status(400).json({
          exito: false,
          mensaje: `Cantidad inválida para el código ${item.codigo}`
        });
      }
    }

    try {

      // ==========================================
      // 2. PREPARAR DETALLES
      // ==========================================

      const detalles = datos.map((item, index) => ({
        CODIGO: item.codigo,
        CANTIDAD: Number(item.cantidad),
        INDICE: item.indice ?? index + 1
      }));

      // ==========================================
      // 3. EJECUTAR TRANSACCIÓN
      // ==========================================

      const codUnico = await withTransaction(
        getCompanyPool('043', 1),
        async (client) => {

          // ACTUALIZAR NOTA_PED_DET

          for (const item of datos) {

            const result = await client.query(
              `UPDATE NOTA_PED_DET
               SET SALCANDESP = SALCANDESP - $1
               WHERE trim(codigo) = trim($2)
                 AND folio = $3
                 AND codigosuc = $4`,
              [
                Number(item.cantidad),
                item.codigo,
                numpedido,
                sucursal
              ]
            );

            if (result.rowCount === 0) {
              throw new Error(
                `No se encontró el código ${item.codigo} para el pedido ${numpedido} y sucursal ${sucursal}`
              );
            }
          }

          // ==========================================
          // 4. INSERTAR DESPACHO EN POSTGRESQL
          // ==========================================

          const resultadoDespa = await client.query(
            `SELECT FN_INSERTAR_CODIGODESPA(
                $1::INTEGER,
                $2::CHAR(3),
                NOW()::TIMESTAMP,
                $3::VARCHAR(50),
                $4::VARCHAR(10),
                $5::JSONB
             ) AS CODUNICO`,
            [
              numpedido,
              sucursal,
              usuario,
              codusu,
              JSON.stringify(detalles)
            ]
          );

          return resultadoDespa.rows[0].codunico;

        }
      );

      // ==========================================
      // 5. RESPUESTA
      // ==========================================

      return responseJson(res, 200, 'ok', {
        exito: true,
        mensaje: 'Actualización y despacho registrados correctamente',
        CODUNICO: codUnico
      });

    } catch (error) {

      console.error('Error al confirmar despacho:', error);

      return responseJson(res, 503, 'Error al actualizar', {
        exito: false,
        mensaje: error.message,
        code: error.code
      });
    }
  }
);


router.post(
  '/api/validarclave',
  verificarToken,
  async (req, res) => {

    const { contrasena } = req.body;

    // Validar que se reciba la contraseña
    if (!contrasena || typeof contrasena !== 'string') {
      return responseJson(res, 400, 'Falta la contraseña', {
        exito: false,
        mensaje: 'Debe proporcionar una contraseña',
      });
    }

    try {

      const rows = await query(
        getCompanyPool('043', 1),
        `SELECT nombre
         FROM USU_DESPA
         WHERE trim(contrasena) = trim($1)
         LIMIT 1`,
        [contrasena],
      );

      // Contraseña no encontrada
      if (rows.length === 0) {
        return responseJson(res, 401, 'Contraseña incorrecta', {
          exito: false,
          mensaje: 'La contraseña no es válida',
        });
      }

      // Contraseña válida
      return responseJson(res, 200, 'ok', {
        exito: true,
        mensaje: 'Contraseña válida',
        nombre: rows[0].nombre,
      });

    } catch (error) {

      console.error('Error al validar contraseña:', error);

      return responseJson(res, 503, 'Error al consultar la base', {
        exito: false,
        mensaje: error.message,
        code: error.code,
      });
    }
  }
);

export default router;
