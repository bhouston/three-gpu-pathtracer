import { BufferAttribute, BufferGeometry, StructTypeNode, Vector4, SkinnedMesh, Matrix3, Matrix4, Raycaster, Triangle, Vector3, MeshBasicMaterial, DoubleSide } from 'three/webgpu';
import { BVHComputeData, bvhNodeStruct, rayStruct, wgslTagFn, wgslTagCode, contextProxyFn } from 'three-mesh-bvh/webgpu';
import { float, uint, vec3 } from 'three/tsl';
import { rayNodeDistance, toTraversalRay, traversalRayStruct } from 'three-mesh-bvh/src/webgpu/shapecastFns/rayShapecastUtils.js';
import { SkinnedMeshBVH, MeshBVH, SAH, NOT_INTERSECTED, INTERSECTED, STOP_TRAVERSAL, OrientedBox } from 'three-mesh-bvh';
import { getFogShadowDistanceFn } from './medium.wgsl.js';
import { ifFeature } from './features.js';
/** @import { Box3, Mesh } from 'three/webgpu' */

const _colorVec = new Vector4();
const _instanceMatrix = /* @__PURE__ */ new Matrix4();
const _boxToMesh = /* @__PURE__ */ new Matrix4();
const _recordMatrix = /* @__PURE__ */ new Matrix4();
const _triangle = /* @__PURE__ */ new Triangle();
const _orientedBox = /* @__PURE__ */ new OrientedBox();
const _normalMatrix = /* @__PURE__ */ new Matrix3();
const _rayOrigin = /* @__PURE__ */ new Vector3();
const _rayDirection = /* @__PURE__ */ new Vector3( 0, 0, 1 );

// raycasts a mesh instance from both sides
const _raycaster = /* @__PURE__ */ new Raycaster();
const _raycastTarget = {
	matrixWorld: _instanceMatrix,
	material: /* @__PURE__ */ new MeshBasicMaterial( { side: DoubleSide } ),
};

// three-mesh-bvh's object record with the material fields appended, and the words they're written at
const RECORD_VISIBLE_WORD = 32;
const RECORD_MATERIAL_INDEX_WORD = 35;
const RECORD_VISIBLE_TO_SHADOW_RAYS_WORD = 36;
const RECORD_COLOR_WORD = 40;
const objectRecordStruct = new StructTypeNode( {
	matrixWorld: 'mat4x4f',
	inverseMatrixWorld: 'mat4x4f',
	visible: 'uint',
	indexOffset: 'uint',
	attributesOffset: 'uint',
	materialIndex: 'uint',
	visibleToShadowRays: 'uint',
	_alignment0: 'uint',
	_alignment1: 'uint',
	_alignment2: 'uint',
	color: 'vec4f',
}, 'PathTracerObjectRecord' );

// three-mesh-bvh's ray hit result. Shadow rays also record the share of bsdf rays the faces they skipped
// would stop, the share of light the partially transparent surfaces they passed block, and the optical
// depth of the fog volume boundaries they passed
const intersectionResultStruct = new StructTypeNode( {
	indices: 'vec4u',
	normal: 'vec3f',
	didHit: 'bool',
	barycoord: 'vec3f',
	objectIndex: 'uint',
	fogDepth: 'vec3f',
	side: 'float',
	dist: 'float',
	skippedOcclusion: 'float',
	occlusion: 'float',
}, 'PathTracerIntersectionResult' );

// a ray's nearest volume hit past "minDist"
const volumeHitStruct = new StructTypeNode( {
	didHit: 'bool',
	materialIndex: 'uint',
	dist: 'float',
	side: 'float',
	minDist: 'float',
}, 'VolumeHit' );

// Pathtracer-specific version of the BVHComputeData tht includes material mapping, property structs
export class PathtracerBVHComputeData extends BVHComputeData {

	constructor( bvh, shadingModel, options = {} ) {

		super( bvh, {
			attributes: {
				position: 'vec3f',
				normal: 'oct16',
				tangent: 'oct16',
			},
			...options,
		} );

		// the shading model owns the materials, the traversal reads them through the node context
		this.shadingModel = shadingModel;
		this.structs.objectRecord = objectRecordStruct;
		this.bvhMap = new Map();

	}

	/**
	 * Returns whether the box, in the space "boxToWorld" maps from, overlaps the mesh's closed volume.
	 *
	 * @param {Box3} box
	 * @param {Matrix4} boxToWorld
	 * @param {Mesh} mesh
	 * @returns {boolean}
	 */
	boxIntersectsMesh( box, boxToWorld, mesh ) {

		const instanceBVHs = this.bvh.bvhMap.get( mesh ) || [];
		for ( let instance = 0; instance < instanceBVHs.length; instance ++ ) {

			const instanceBVH = instanceBVHs[ instance ];
			if ( ! instanceBVH ) {

				continue;

			}

			_instanceMatrix.copy( mesh.matrixWorld );
			if ( mesh.isInstancedMesh || mesh.isBatchedMesh ) {

				mesh.getMatrixAt( instance, _instanceMatrix ).premultiply( mesh.matrixWorld );

			}

			_boxToMesh.copy( _instanceMatrix ).invert().multiply( boxToWorld );
			_orientedBox.set( box.min, box.max, _boxToMesh );
			_orientedBox.needsUpdate = true;

			// the volume's surface passes through the box
			const crossesSurface = instanceBVH.shapecast( {
				intersectsBounds: bounds => _orientedBox.intersectsBox( bounds ),
				intersectsTriangle: triangle => _orientedBox.intersectsTriangle( triangle ),
			} );

			if ( crossesSurface ) {

				return true;

			}

			// otherwise the box is inside if the nearest hit is a back face
			box.getCenter( _rayOrigin ).applyMatrix4( boxToWorld );
			_raycaster.set( _rayOrigin, _rayDirection );
			_raycaster.firstHitOnly = true;
			const hit = instanceBVH.raycastObject3D( _raycastTarget, _raycaster )[ 0 ];
			if ( hit ) {

				_normalMatrix.getNormalMatrix( _instanceMatrix );
				if ( hit.face.normal.applyMatrix3( _normalMatrix ).dot( _rayDirection ) > 0 ) {

					return true;

				}

			}

		}

		return false;

	}

	updateUvAttributesFromScene() {

		const { attributes } = this;
		const keys = new Set( [ 'color' ] );
		delete attributes.color;
		for ( let i = 0; i < 8; i ++ ) {

			const key = i === 0 ? 'uv' : 'uv' + i;
			delete attributes[ key ];
			keys.add( key );

		}

		this.getRootObject().traverse( c => {

			if ( c.geometry ) {

				for ( const key in c.geometry.attributes ) {

					if ( keys.has( key ) ) {

						if ( key === 'color' ) {

							attributes[ key ] = '4x16float';

						} else if ( /^uv/.test( key ) ) {

							attributes[ key ] = 'vec2f';

						} else {

							attributes[ key ] = 'vec4f';

						}

					}

				}

			}

		} );

	}

	updateUvSampleFunction() {

		// TODO: eventually it may be best to pack the uvs into an array in the
		// attribute struct so they can be sampled via array index but TSL structs
		// make this difficult at the moment. It may break down when a uv channel
		// unused, as well.
		const { structs, fns } = this;

		// generate the switch cases for the uv channels
		const cases = [];
		let fallback = null;
		structs.attributes.membersLayout.forEach( ( { name } ) => {

			if ( /^uv/.test( name ) ) {

				const channel = name === 'uv' ? 0 : Number( name.replace( /^uv/, '' ) );
				cases.push( /* wgsl */`
					case ${ channel }u: {

						return vertexData.${ name }.xy;

					}
				` );

				if ( fallback === null ) {

					fallback = `vertexData.${ name }.xy`;

				}

			}

		} );

		fns.getUvFromChannel = wgslTagFn/* wgsl */`
			fn getUvFromChannel( vertexData: ${ structs.attributes }, packed: i32 ) -> vec2f {

				// the uv channel is packed into bits 23-25 of the "*Map" descriptor
				let channel = u32( ( packed >> 23 ) & 0x7 );
				switch ( channel ) {

					${ cases.join( '\n' ) }
					default: {

						return ${ fallback ?? 'vec2f( 0.0 )' };

					}

				}

			}
		`;

	}

	updateColorSampleFn() {

		// create a function for retrieving the color from the vertex data instance. If the struct does not include
		// color then return white.
		const { structs, fns } = this;
		const hasColor = Boolean( structs.attributes.membersLayout.find( ( { name } ) => name === 'color' ) );
		if ( hasColor ) {

			fns.getColor = wgslTagFn/* wgsl */`
				fn getColor( vertexData: ${ structs.attributes } ) -> vec4f {

					return vertexData.color;

				}
			`;

		} else {

			fns.getColor = wgslTagFn/* wgsl */`
				fn getColor( vertexData: ${ structs.attributes } ) -> vec4f {

					return vec4f( 1.0 );

				}
			`;

		}

	}

	useTransparencyRaycastFn() {

		const { storage, fns } = this;
		const { objects, triangles } = storage;

		// the shading model decides how a material's surfaces are hit and its volume traversed
		const getHitOpacity = contextProxyFn( 'shadingModel.fns.getHitOpacity' );
		const getMaterialMedium = contextProxyFn( 'shadingModel.fns.getMaterialMedium' );

		// the object being traversed, set when the ray is transformed into its space
		const currentObjectIndex = uint().toVar( 'bvh_objectIndex' );

		// The distance to the end of the ray or the closest hit so far, and that hit as the barycoords of
		// its second and third vertex, the determinant, its triangle and its object. A hit writes these
		// alone and the result is derived from them once the traversal is complete, as in three-mesh-bvh.
		const closest = float().toVar( 'bvh_pathClosestDist' );
		const closestHit = vec3().toVar( 'bvh_pathClosestHit' );
		const closestTriangle = uint().toVar( 'bvh_pathClosestTriangle' );
		const closestObject = uint().toVar( 'bvh_pathClosestObject' );

		// Tests the ray against triangle "ti" with nothing called for the inline records, declaring the
		// triangle's "indices", the barycoords "u" and "v" of its second and third vertex, the determinant
		// "det", the world distance "dist" and whether the ray hits it in front of its origin as "isHit".
		const testTriangle = () => wgslTagCode/* wgsl */`
			${ this.inlineTriangles ? wgslTagCode/* wgsl */`
			let base = indexOffset + ti * 3u;
			let record0 = ${ triangles }[ base ];
			let record1 = ${ triangles }[ base + 1u ];
			let record2 = ${ triangles }[ base + 2u ];
			let edge1 = bitcast<vec3f>( record0.xyz );
			let edge2 = bitcast<vec3f>( record1.xyz );
			let a = bitcast<vec3f>( record2.xyz );
			let indices = vec3u( record0.w, record1.w, record2.w );
			` : wgslTagCode/* wgsl */`
			let indices = ${ fns.getTriangleIndices }( ti, indexOffset );
			let a = ${ fns.getVertexPosition }( indices.x, attributesOffset );
			let edge1 = ${ fns.getVertexPosition }( indices.y, attributesOffset ) - a;
			let edge2 = ${ fns.getVertexPosition }( indices.z, attributesOffset ) - a;
			` }
			let n = cross( edge1, edge2 );
			let det = - dot( ray.direction, n );
			let invdet = 1.0 / det;
			let AO = ray.origin - a;
			let DAO = cross( AO, ray.direction );
			let u = dot( edge2, DAO ) * invdet;
			let v = - dot( edge1, DAO ) * invdet;
			let t = dot( AO, n ) * invdet;
			let dist = t * ray.distScale;
			let isHit = abs( det ) >= 1e-15 && u >= 0.0 && v >= 0.0 && u + v <= 1.0 && t >= 0.0;
		`;

		// the reciprocal direction and distance scale of the ray are derived once per object rather than per node
		const transformShapeFn = wgslTagFn/* wgsl */`
			fn transformRay( ray: ptr<function, ${ traversalRayStruct }>, objectIndex: u32 ) -> bool {

				let toLocal = ${ objects }[ objectIndex ].inverseMatrixWorld;
				let origin = ( toLocal * vec4f( ray.origin, 1.0 ) ).xyz;
				let direction = ( toLocal * vec4f( ray.direction, 0.0 ) ).xyz;
				let len = length( direction );
				*ray = ${ toTraversalRay }( origin, direction / len, ray.maxDist, 1.0 / len );
				${ currentObjectIndex } = objectIndex;
				return true;

			}
		`;

		// the nearest hit on the material's visible side, past fully transparent and alpha tested surfaces
		const firstHitTraversal = this.getShapecastFn( {
			name: 'raycastFirstHitTraversal',
			shapeStruct: traversalRayStruct,
			resultStruct: intersectionResultStruct,
			transformShapeFn,

			nodeDistanceFn: wgslTagFn/* wgsl */`
				fn firstHitNodeDistance( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ intersectionResultStruct }> ) -> vec4f {

					// skip the bounds beyond the end of the ray or the closest hit so far
					let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
					return select( dist, vec4f( - 1.0 ), dist >= vec4f( ${ closest } ) );

				}
			`,
			intersectRangeFn: wgslTagFn/* wgsl */`
				fn intersectRange( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ intersectionResultStruct }> ) -> u32 {

					var didHit = false;
					for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

						${ testTriangle() }
						if ( isHit && dist < ${ closest } ) {

							// partial opacity is resolved at surface processing, but faces on the side the material
							// doesn't render, fully transparent and alpha tested surfaces are skipped here
							let objectIndex = ${ currentObjectIndex };
							let opacity = ${ getHitOpacity }( ${ objects }[ objectIndex ].materialIndex, ${ objects }[ objectIndex ].color.a, indices, attributesOffset, vec3f( 1.0 - u - v, u, v ), sign( det ) );
							if ( opacity <= 0.0 ) {

								continue;

							}

							${ closest } = dist;
							${ closestHit } = vec3f( u, v, det );
							${ closestTriangle } = ti;
							${ closestObject } = objectIndex;
							didHit = true;

						}

					}

					return select( ${ NOT_INTERSECTED }u, ${ INTERSECTED }u, didHit );

				}
			`,
		} );

		// bounded by the ray's "maxDist" and the distance of a hit already in the result - 0 means unbounded
		const raycastFirstHit = wgslTagFn/* wgsl */`
			fn raycastFirstHit( ray: ${ rayStruct }, result: ptr<function, ${ intersectionResultStruct }> ) -> bool {

				let maxDist = select( 3.402823e38, ray.maxDist, ray.maxDist > 0.0 );
				${ closest } = select( maxDist, min( maxDist, result.dist ), result.didHit );
				if ( ! ${ firstHitTraversal }( ${ toTraversalRay }( ray.origin, ray.direction, maxDist, 1.0 ), result ) ) {

					return false;

				}

				// derive the result from the closest hit, once the traversal is complete
				let objectIndex = ${ closestObject };
				let indexOffset = ${ objects }[ objectIndex ].indexOffset;
				let attributesOffset = ${ objects }[ objectIndex ].attributesOffset;
				let ti = ${ closestTriangle };
				let uvd = ${ closestHit };
				let triangle = ${ fns.getTriangle }( ti, indexOffset, attributesOffset );
				result.didHit = true;
				result.dist = ${ closest };
				result.side = sign( uvd.z );
				result.barycoord = vec3f( 1.0 - uvd.x - uvd.y, uvd.x, uvd.y );
				result.normal = normalize( ( transpose( ${ objects }[ objectIndex ].inverseMatrixWorld ) * vec4f( result.side * cross( triangle[ 0 ], triangle[ 1 ] ), 0.0 ) ).xyz );
				result.indices = vec4u( ${ fns.getTriangleIndices }( ti, indexOffset ), ti );
				result.objectIndex = objectIndex;
				return true;

			}
		`;
		raycastFirstHit.outputType = intersectionResultStruct;
		raycastFirstHit.functionName = 'raycastFirstHit';
		fns.raycastFirstHit = raycastFirstHit;

		// shadow rays hit both sides, pass through the objects not visible to them and partially transparent
		// surfaces, and stop at the first opaque hit
		// TODO: shadow rays could use a thinner result struct with only the occlusion fields
		const shadowTraversal = this.getShapecastFn( {
			name: 'raycastShadowTraversal',
			shapeStruct: traversalRayStruct,
			resultStruct: intersectionResultStruct,
			transformShapeFn,

			nodeDistanceFn: wgslTagFn/* wgsl */`
				fn shadowNodeDistance( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ intersectionResultStruct }> ) -> vec4f {

					let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
					return select( dist, vec4f( - 1.0 ), dist >= vec4f( ray.maxDist ) );

				}
			`,
			intersectRangeFn: wgslTagFn/* wgsl */`
				fn intersectShadowRange( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ intersectionResultStruct }> ) -> u32 {

					for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

						${ testTriangle() }
						if ( isHit && dist < ray.maxDist ) {

							let objectIndex = ${ currentObjectIndex };
							let materialIndex = ${ objects }[ objectIndex ].materialIndex;
							let objectAlpha = ${ objects }[ objectIndex ].color.a;
							let barycoord = vec3f( 1.0 - u - v, u, v );
							let side = sign( det );

							// pass fog volume boundaries, in any order: entering adds the fog's optical depth back from
							// the fog shadow distance, and leaving takes it away
							${ ifFeature( 'FOG' )/* wgsl */`
								let medium = ${ getMaterialMedium }( materialIndex );
								if ( medium.fogVolume ) {

									let depth = medium.extinction * ( ${ getFogShadowDistanceFn }( ray.maxDist ) - dist );
									result.fogDepth += select( - depth, depth, side > 0.0 );
									continue;

								}
							` }

							// faces on either side block the light, past fully transparent and alpha tested surfaces
							let opacity = ${ getHitOpacity }( materialIndex, objectAlpha, indices, attributesOffset, barycoord, 0.0 );
							if ( opacity <= 0.0 ) {

								continue;

							}

							// skip the objects not visible to shadow rays. Record the share of bsdf rays this face
							// would stop on the side the material renders: all of them if it's opaque, its opacity if
							// it's partially transparent
							if ( ${ objects }[ objectIndex ].visibleToShadowRays == 0u ) {

								let sideOpacity = ${ getHitOpacity }( materialIndex, objectAlpha, indices, attributesOffset, barycoord, side );
								result.skippedOcclusion += ( 1.0 - result.skippedOcclusion ) * sideOpacity;
								continue;

							}

							// pass partially transparent surfaces, each blocking its opacity's share of the light still
							// getting through, just as bsdf rays pass them by chance
							if ( opacity < 1.0 ) {

								result.occlusion += ( 1.0 - result.occlusion ) * opacity;
								continue;

							}

							// the first opaque hit ends the whole traversal
							result.didHit = true;
							result.objectIndex = objectIndex;
							return ${ STOP_TRAVERSAL }u;

						}

					}

					return ${ NOT_INTERSECTED }u;

				}
			`,
		} );

		const raycastShadow = wgslTagFn/* wgsl */`
			fn raycastShadow( ray: ${ rayStruct }, result: ptr<function, ${ intersectionResultStruct }> ) -> bool {

				let maxDist = select( 3.402823e38, ray.maxDist, ray.maxDist > 0.0 );
				return ${ shadowTraversal }( ${ toTraversalRay }( ray.origin, ray.direction, maxDist, 1.0 ), result );

			}
		`;
		raycastShadow.outputType = intersectionResultStruct;
		raycastShadow.functionName = 'raycastShadow';
		fns.raycastShadow = raycastShadow;

		// The nearest volume hit past "minDist"
		const volumeTraversal = this.getShapecastFn( {
			name: 'raycastVolumeHitTraversal',
			shapeStruct: traversalRayStruct,
			resultStruct: volumeHitStruct,

			nodeDistanceFn: wgslTagFn/* wgsl */`
				fn volumeNodeDistance( ray: ${ traversalRayStruct }, node: ${ bvhNodeStruct }, result: ptr<function, ${ volumeHitStruct }> ) -> vec4f {

					let dist = ${ rayNodeDistance }( ray, node ) * ray.distScale;
					return select( dist, vec4f( - 1.0 ), dist >= vec4f( ${ closest } ) );

				}
			`,
			intersectRangeFn: wgslTagFn/* wgsl */`
				fn intersectVolumeRange( ray: ${ traversalRayStruct }, offset: u32, count: u32, indexOffset: u32, attributesOffset: u32, result: ptr<function, ${ volumeHitStruct }> ) -> u32 {

					var didHit = false;
					for ( var ti = offset; ti < offset + count; ti = ti + 1u ) {

						${ testTriangle() }
						if ( isHit && dist > result.minDist && dist < ${ closest } ) {

							// fully transparent and alpha tested surfaces on either side are passed
							let objectIndex = ${ currentObjectIndex };
							let materialIndex = ${ objects }[ objectIndex ].materialIndex;
							let opacity = ${ getHitOpacity }( materialIndex, ${ objects }[ objectIndex ].color.a, indices, attributesOffset, vec3f( 1.0 - u - v, u, v ), 0.0 );
							if ( opacity <= 0.0 ) {

								continue;

							}

							${ closest } = dist;
							result.didHit = true;
							result.materialIndex = materialIndex;
							result.dist = dist;
							result.side = sign( det );
							didHit = true;

						}

					}

					return select( ${ NOT_INTERSECTED }u, ${ INTERSECTED }u, didHit );

				}
			`,
			// objects that aren't volumes are skipped
			transformShapeFn: wgslTagFn/* wgsl */`
				fn transformVolumeRay( ray: ptr<function, ${ traversalRayStruct }>, objectIndex: u32 ) -> bool {

					let isVolume = ${ getMaterialMedium }( ${ objects }[ objectIndex ].materialIndex ).volume;
					return isVolume && ${ transformShapeFn }( ray, objectIndex );

				}
			`,
		} );

		// the volume hits are not bounded by the ray's "maxDist"
		const raycastVolumeHit = wgslTagFn/* wgsl */`
			fn raycastVolumeHit( ray: ${ rayStruct }, result: ptr<function, ${ volumeHitStruct }> ) -> bool {

				${ closest } = select( 3.402823e38, result.dist, result.didHit );
				return ${ volumeTraversal }( ${ toTraversalRay }( ray.origin, ray.direction, 3.402823e38, 1.0 ), result );

			}
		`;
		raycastVolumeHit.outputType = volumeHitStruct;
		raycastVolumeHit.functionName = 'raycastVolumeHit';
		fns.raycastVolumeHit = raycastVolumeHit;

	}

	async update() {

		this.updateUvAttributesFromScene();

		// the material indices are written with the object records, so the shading model's materials must
		// be updated first
		const { bvh } = this;
		await super.update();

		// nothing was built when a later "update" or "dispose" cancelled this one
		if ( this.bvh === bvh ) {

			return;

		}

		// build the channel -> uv lookup now that the geometry struct (and its uv members) exist
		this.updateUvSampleFunction();
		this.updateColorSampleFn();

		this.bvhMap.clear();
		this.useTransparencyRaycastFn();

	}

	updateTransforms() {

		// the first "update" writes them
		if ( this.bvh !== null ) {

			super.updateTransforms();

		}

	}

	setShadingModel( shadingModel ) {

		this.shadingModel = shadingModel;
		this.updateMaterialIndices();

	}

	updateMaterialIndices() {

		// the first "update" writes them with the object records
		const objectsStorage = this.storage.objects.proxyNode;
		if ( objectsStorage === null ) {

			return;

		}

		this.getAllObjectInfo().forEach( info => {

			this.writeMaterialData( info, info.objectIndex, objectsStorage.value.array.buffer );

		} );
		objectsStorage.value.needsUpdate = true;

	}

	// returns the material associated with the bvh group
	getMaterial( { object, group } ) {

		const { material, geometry } = object;
		return Array.isArray( material ) ? material[ geometry.groups[ group ].materialIndex ] : material;

	}

	// adds whether the object record is visible to the object info
	// TODO: remove once three-mesh-bvh reports "visible" in the object info (three-mesh-bvh#1029)
	_getObjectInfoAt( objectIndex ) {

		const records = this.storage.objects.proxyNode.value.array;
		return {
			...super._getObjectInfoAt( objectIndex ),
			visible: records[ objectIndex * objectRecordStruct.getLength() + RECORD_VISIBLE_WORD ] !== 0,
		};

	}

	// calls back with each triangle of an object in world space and the triangle's index
	// TODO: use a public function instead of "_getObjectInfoAt" once three-mesh-bvh has one
	forEachTriangle( objectIndex, callback ) {

		const { storage, attributeLayout } = this;
		const { indexOffset, attributesOffset, primitiveOffset, primitiveCount } = this._getObjectInfoAt( objectIndex );
		const geometry = storage.geometry.proxyNode.value.array;
		const indices = this.inlineTriangles ? storage.triangles.proxyNode.value.array : geometry;
		const attributes = new Float32Array( geometry.buffer, geometry.byteOffset, geometry.length );
		const records = storage.objects.proxyNode.value.array;
		_recordMatrix.fromArray( new Float32Array( records.buffer, records.byteOffset, records.length ), objectIndex * objectRecordStruct.getLength() );

		// the position of the first vertex in the packed attributes
		const { stride, members } = attributeLayout;
		const positionsOffset = attributesOffset + members.find( ( { name } ) => name === 'position' ).offset;

		const { a, b, c } = _triangle;
		for ( let i = primitiveOffset; i < primitiveOffset + primitiveCount; i ++ ) {

			const i3 = indexOffset + i * 3;
			const step = this.inlineTriangles ? 4 : 1;
			const base = this.inlineTriangles ? i3 * 4 + 3 : i3;
			a.fromArray( attributes, positionsOffset + indices[ base ] * stride ).applyMatrix4( _recordMatrix );
			b.fromArray( attributes, positionsOffset + indices[ base + step ] * stride ).applyMatrix4( _recordMatrix );
			c.fromArray( attributes, positionsOffset + indices[ base + step * 2 ] * stride ).applyMatrix4( _recordMatrix );
			callback( _triangle, i );

		}

	}

	writeMaterialData( info, writeOffset, targetBuffer ) {

		// write material data to the object record
		const { shadingModel } = this;
		const { object, instanceId } = info;

		const recordOffset = writeOffset * objectRecordStruct.getLength();
		const recordBufferU32 = new Uint32Array( targetBuffer );

		const index = shadingModel.getMaterialIndex( this.getMaterial( info ) );
		if ( index === - 1 ) {

			// hide the object when there is no material
			recordBufferU32[ recordOffset + RECORD_VISIBLE_WORD ] = 0;

		}

		// save the material index
		recordBufferU32[ recordOffset + RECORD_MATERIAL_INDEX_WORD ] = index;

		// write color
		// TODO: note that both BatchedMesh and InstancedMesh "getColorAt" functions throw
		// if colors have not been defined.
		if ( object.isInstancedMesh && object.instanceColor ) {

			object.getColorAt( instanceId, _colorVec );
			_colorVec.w = 1.0;

		} else if ( object.isBatchedMesh && object._colorsTexture ) {

			object.getColorAt( instanceId, _colorVec );

		} else {

			_colorVec.setScalar( 1 );

		}

		_colorVec.toArray( new Float32Array( targetBuffer ), recordOffset + RECORD_COLOR_WORD );

	}

	writeObjectRecord( info, premultiplyMatrix, writeOffset, targetBuffer ) {

		super.writeObjectRecord( info, premultiplyMatrix, writeOffset, targetBuffer );
		this.writeMaterialData( info, writeOffset, targetBuffer );

		// whether shadow rays see the object
		const recordBufferU32 = new Uint32Array( targetBuffer );
		recordBufferU32[ writeOffset * objectRecordStruct.getLength() + RECORD_VISIBLE_TO_SHADOW_RAYS_WORD ] = info.object.visibleToShadowRays === false ? 0 : 1;

	}

	getBVH( object, instanceId, rangeTarget ) {

		const { bvhMap } = this;
		const bvh = super.getBVH( object, instanceId, rangeTarget );
		if ( bvhMap.has( bvh ) ) {

			const data = bvhMap.get( bvh );
			Object.assign( rangeTarget, data.range );
			return data.bvh;

		} else if ( bvh.indirect ) {

			// "indirect" bvhs are not supported since they cannot be unpacked in a way tht will allow for coherent material indices
			const proxyGeometry = new BufferGeometry();
			proxyGeometry.attributes = bvh.geometry.attributes;

			let array;
			if ( bvh.geometry.index ) {

				array = bvh.geometry.index.array.slice( rangeTarget.start, rangeTarget.count + rangeTarget.start );

			} else {

				const { start, count } = rangeTarget;
				array = new Uint32Array( count );
				for ( let i = 0, l = rangeTarget.count; i < l; i ++ ) {

					array[ i ] = start + i;

				}

			}

			proxyGeometry.index = new BufferAttribute( array, 1 );
			rangeTarget.start = 0;

			let newBVH;
			if ( bvh instanceof SkinnedMeshBVH ) {

				const sourceMesh = bvh.mesh;
				const clonedMesh = new SkinnedMesh( proxyGeometry );
				clonedMesh.copy( sourceMesh );
				clonedMesh.matrixWorld
					.copy( sourceMesh.matrixWorld )
					.decompose( clonedMesh.position, clonedMesh.quaternion, clonedMesh.scale );

				newBVH = new SkinnedMeshBVH( clonedMesh, { strategy: SAH, targetLeafSize: 5 } );

			} else {

				newBVH = new MeshBVH( proxyGeometry, { strategy: SAH, targetLeafSize: 5 } );

			}

			bvhMap.set( bvh, { bvh: newBVH, range: { ...rangeTarget } } );
			return newBVH;

		} else {

			return bvh;

		}

	}

}
